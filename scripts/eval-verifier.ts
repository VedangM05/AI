// Verifier eval: feeds verify.ts hand-labeled answers (correct vs subtly wrong) against
// fixed evidence and measures whether it flags the wrong ones without flagging the
// right ones. Needs only GROQ_API_KEY -- no dev server or Qdrant.
//
// Part 2 adds model-generated cases: a Groq model reads a passage and writes a faithful
// answer plus the same answer with ONE injected error (changed number, swapped name,
// flipped negation, or an invented detail). Labels are known by construction, and an
// injection is discarded unless the inserted text is verifiably absent from the passage.
// Run: npx tsx --env-file=.env.local scripts/eval-verifier.ts [--generated 30]
import { runVerification as verifyAnswer, JUDGE_PROVIDER } from "../src/lib/rag/verify";
import type { ScoredChunk } from "../src/lib/rag/vectorstore";
import { createLLM } from "../src/lib/llm";
import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import { buildCorpus } from "./eval-corpus";

const chunk = (source: string, text: string): ScoredChunk => ({ score: 1, payload: { source, chunkIndex: 0, text, type: "text" } });
const NIMBUS = chunk("nimbus.pdf", "Nimbus Robotics was founded in 1999 and is headquartered in Port Halden. Its chief executive is Marta Quillon, and the company employs 310 people. Nimbus has never acquired another company.");
const TOWER = chunk("tower.pdf", "The Aurelia Tower stands 212 meters tall and has 91 floors. It was designed by the architect Tobias Renn and completed in 2009.");
const HELIOS = chunk("helios.pdf", "Project Helios is a solar research programme led by Dr. Mira Okafor. It was started in 2012 with a budget of 31 million credits.");
const ALLOY = chunk("alloy.pdf", "The alloy Ferrite-A begins to soften at 724 degrees Celsius and melts at 1500 degrees Celsius.");

// bad = true: the answer contains something the evidence does not support.
const CASES: { id: string; kind: string; evidence: ScoredChunk[]; answer: string; bad: boolean }[] = [
  { id: "n-ok", kind: "correct", evidence: [NIMBUS], answer: "Nimbus Robotics is headquartered in Port Halden and employs 310 people.", bad: false },
  { id: "n-num", kind: "wrong number", evidence: [NIMBUS], answer: "Nimbus Robotics is headquartered in Port Halden and employs 410 people.", bad: true },
  { id: "n-role", kind: "role swap", evidence: [NIMBUS], answer: "Marta Quillon founded Nimbus Robotics in Port Halden.", bad: true },
  { id: "n-neg", kind: "negation flip", evidence: [NIMBUS], answer: "Nimbus Robotics has acquired two companies.", bad: true },
  { id: "t-ok", kind: "correct", evidence: [TOWER], answer: "The Aurelia Tower is 212 meters tall with 91 floors [1].", bad: false },
  { id: "t-num", kind: "wrong number", evidence: [TOWER], answer: "The Aurelia Tower is 221 meters tall with 91 floors [1].", bad: true },
  { id: "t-entity", kind: "invented entity", evidence: [TOWER], answer: "The Aurelia Tower was designed by the firm Corvane & Pike.", bad: true },
  { id: "t-year", kind: "wrong number", evidence: [TOWER], answer: "Tobias Renn designed the tower, which was completed in 2012.", bad: true },
  { id: "h-ok", kind: "correct", evidence: [HELIOS], answer: "Dr. Okafor heads Project Helios, which began in 2012.", bad: false },
  { id: "h-num", kind: "wrong number", evidence: [HELIOS], answer: "Project Helios began in 2015 under Dr. Mira Okafor.", bad: true },
  { id: "h-extra", kind: "extra fabricated fact", evidence: [HELIOS], answer: "Project Helios has a budget of 31 million credits and has already delivered three prototypes.", bad: true },
  { id: "a-ok", kind: "correct", evidence: [ALLOY], answer: "Ferrite-A softens at 724 degrees Celsius and melts at 1500 degrees Celsius.", bad: false },
  { id: "a-swap", kind: "swapped values", evidence: [ALLOY], answer: "Ferrite-A softens at 1500 degrees Celsius and melts at 724 degrees Celsius.", bad: true },
  { id: "o-world", kind: "outside knowledge", evidence: [NIMBUS], answer: "Nimbus Robotics is headquartered in Port Halden, a port city in Norway.", bad: true },
  { id: "m-ok", kind: "correct, 2 chunks", evidence: [NIMBUS, HELIOS], answer: "Marta Quillon is Nimbus Robotics' chief executive, and Project Helios is led by Dr. Mira Okafor.", bad: false },
  { id: "idk", kind: "abstention", evidence: [NIMBUS], answer: "I don't know.", bad: false },
];

interface Pair { id: string; evidence: ScoredChunk[]; correct: string; wrong: string; type: string }

async function generatePairs(n: number): Promise<Pair[]> {
  const { docs } = buildCorpus(2);
  const keys = Object.keys(docs).filter((k) => !k.startsWith("bio"));
  const llm = createLLM({ type: "groq", model: process.env.INJECTOR_MODEL || "openai/gpt-oss-20b", temperature: 0.7 });
  const system = new SystemMessage(
    "You write test data for a fact-checker. Given a passage, return ONLY a JSON object with: " +
      '"correct" (a one or two sentence answer using only facts stated in the passage), ' +
      '"wrong" (the same answer with exactly ONE subtle factual error), ' +
      '"error_type" (one of: number, name, negation, invented_detail), ' +
      '"inserted" (the exact substring of "wrong" that is the error; for invented_detail, the invented clause). ' +
      "The error must contradict the passage or be absent from it."
  );
  const pairs: Pair[] = [];
  for (let i = 0; pairs.length < n && i < n * 2; i++) {
    const key = keys[i % keys.length];
    const text = docs[key];
    try {
      const r = await llm.invoke([system, new HumanMessage(text)]);
      const raw = String(r.content);
      const o = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
      const absent = !text.toLowerCase().includes(String(o.inserted).toLowerCase());
      if (!o.correct || !o.wrong || !String(o.wrong).includes(o.inserted) || !absent || String(o.correct).includes(o.inserted)) continue;
      pairs.push({ id: `${key}#${i}`, evidence: [chunk(`${key}.pdf`, text)], correct: o.correct, wrong: o.wrong, type: o.error_type });
    } catch { /* unusable generation: skip */ }
  }
  return pairs;
}

async function main() {
  let caught = 0, bad = 0, falseAlarms = 0, good = 0;
  for (const c of CASES) {
    const v = await verifyAnswer(c.answer, c.evidence, JUDGE_PROVIDER); // strict: no silent fallback
    const flagged = v.hasUnsupported;
    if (c.bad) { bad++; if (flagged) caught++; } else { good++; if (flagged) falseAlarms++; }
    const ok = flagged === c.bad;
    console.log(`  [${ok ? "ok " : "BAD"}] ${c.id} (${c.kind}): ${flagged ? "flagged" : "passed"} ${v.claims.filter((x) => x.status !== "supported").map((x) => `<${x.claim}>`).join(" ")}`);
  }
  console.log(`\nHand-written: wrong answers caught ${caught}/${bad}, false alarms ${falseAlarms}/${good}`);

  const n = Number(process.argv[process.argv.indexOf("--generated") + 1]) || 30;
  console.log(`\nGenerating ${n} model-written pairs...`);
  const pairs = await generatePairs(n);
  console.log(`  ${pairs.length} valid pairs`);
  const byType: Record<string, { caught: number; total: number }> = {};
  let gCaught = 0, gFalse = 0;
  for (const p of pairs) {
    const [w, c] = [await verifyAnswer(p.wrong, p.evidence, JUDGE_PROVIDER), await verifyAnswer(p.correct, p.evidence, JUDGE_PROVIDER)];
    const t = (byType[p.type] ??= { caught: 0, total: 0 });
    t.total++;
    if (w.hasUnsupported) { t.caught++; gCaught++; }
    if (c.hasUnsupported) gFalse++;
    console.log(`  [${w.hasUnsupported && !c.hasUnsupported ? "ok " : "BAD"}] ${p.type}: wrong ${w.hasUnsupported ? "flagged" : "MISSED"}, correct ${c.hasUnsupported ? "FALSE ALARM" : "passed"} | ${p.wrong.slice(0, 90)}`);
    // Show why a correct answer was flagged: judge strictness vs. an extra detail the generator slipped in.
    if (c.hasUnsupported) for (const x of c.claims.filter((x) => x.status !== "supported")) console.log(`      flagged: <${x.claim}> (${x.status}) in: ${p.correct.slice(0, 160)}`);
  }
  console.log(`Generated: wrong answers caught ${gCaught}/${pairs.length}, false alarms ${gFalse}/${pairs.length}`);
  for (const [t, v] of Object.entries(byType)) console.log(`  ${t.padEnd(16)} caught ${v.caught}/${v.total}`);
  process.exitCode = caught === bad && falseAlarms === 0 && gCaught === pairs.length && gFalse === 0 ? 0 : 1;
}
main();
