// Stress/pipeline test: generates a LONG PDF (needle facts buried at 10/50/90%) and
// a GIBBERISH PDF, ingests both through /api/ingest, then exercises chat, history,
// the run recorder, and resume against a running dev server.
//
// Requires: `npm run dev`, GROQ_API_KEY + GOOGLE_API_KEY, Qdrant at QDRANT_URL.
// Run: npx tsx --env-file=.env.local scripts/pipeline-test.ts [--pages 60]
// PDFs are also left in .data/testdata/ so you can upload them via the UI.
import { readFileSync, writeFileSync, mkdirSync, rmSync } from "fs";
import { execFileSync } from "child_process";
import { join } from "path";
import { QdrantClient } from "@qdrant/js-client-rest";

const BASE_URL = process.env.E2E_BASE_URL || "http://localhost:3000";
const PAGES = Number(process.argv[process.argv.indexOf("--pages") + 1]) || 60;
const OUT_DIR = join(process.cwd(), ".data", "testdata");
const RUN = Math.floor(1000 + Math.random() * 9000);
const LONG_NAME = `pipeline-long-${RUN}.pdf`;
const GIBBERISH_NAME = `pipeline-gibberish-${RUN}.pdf`;

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail?: string) {
  console.log(`  [${ok ? "pass" : "FAIL"}] ${name}${!ok && detail ? ` -- ${detail}` : ""}`);
  if (ok) passed++;
  else failed++;
}

// Seeded PRNG so the same run number reproduces the same text.
let seed = RUN;
const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
const pick = <T,>(a: T[]) => a[Math.floor(rand() * a.length)];

const WORDS = "river market signal ledger harbor copper window orbit canvas thread garden engine bridge lantern valley archive meadow compass ribbon quarry beacon harvest tunnel anchor glacier pepper timber summit marble velvet cipher".split(" ");
const sentence = () =>
  `The ${pick(WORDS)} ${pick(WORDS)} was reviewed near the ${pick(WORDS)} ${pick(WORDS)}, and the ${pick(WORDS)} report noted ${Math.floor(rand() * 900 + 100)} units of ${pick(WORDS)}.`;
const paragraph = () => Array.from({ length: 5 }, sentence).join(" ");
const gibberishWord = () =>
  Array.from({ length: 4 + Math.floor(rand() * 9) }, () => "bcdfghjklmnpqrstvwxzaeiou"[Math.floor(rand() * 25)]).join("");

// Needle facts with per-run unique values, so leftovers from older runs can't satisfy a query.
const NEEDLES = [
  { at: 0.1, q: "What is the access phrase for Outpost KESTREL?", answer: `heron-${RUN}`, text: `The access phrase for Outpost KESTREL is heron-${RUN}.` },
  { at: 0.5, q: "How many crates did the Marlowe expedition lose in the storm?", answer: String(RUN), text: `The Marlowe expedition lost exactly ${RUN} crates in the storm.` },
  { at: 0.9, q: "Who is the night archivist at the Dunmore depot?", answer: `Ilsa Varga-${RUN}`, text: `The night archivist at the Dunmore depot is Ilsa Varga-${RUN}.` },
];

function textToPdf(name: string, text: string): string {
  mkdirSync(OUT_DIR, { recursive: true });
  const txt = join(OUT_DIR, name.replace(/\.pdf$/, ".txt"));
  const pdf = join(OUT_DIR, name);
  writeFileSync(txt, text);
  writeFileSync(pdf, execFileSync("cupsfilter", [txt], { stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1 << 28 }));
  return pdf;
}

// ~5 paragraphs per PDF page of 80-col text.
function buildLongText(): string {
  const total = PAGES * 5;
  const needleAt = new Map(NEEDLES.map((n) => [Math.floor(n.at * total), n.text]));
  return Array.from({ length: total }, (_, i) =>
    needleAt.has(i) ? `${paragraph()}\n\n${needleAt.get(i)}` : paragraph()
  ).join("\n\n");
}

function buildGibberishText(): string {
  return Array.from({ length: 40 }, () =>
    Array.from({ length: 120 }, gibberishWord).join(" ")
  ).join("\n\n");
}

let cookie = "";
async function api(path: string, init: RequestInit = {}) {
  const res = await fetch(`${BASE_URL}${path}`, { ...init, headers: { ...init.headers, ...(cookie && { cookie }) } });
  const set = res.headers.get("set-cookie");
  if (set) cookie = set.split(";")[0];
  return { ok: res.ok, status: res.status, data: await res.json() };
}
const chat = (body: object) =>
  api("/api/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

async function ingest(file: string, name: string) {
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(readFileSync(file))], { type: "application/pdf" }), name);
  return api("/api/ingest", { method: "POST", body: form });
}

async function cleanup() {
  const client = new QdrantClient({ url: process.env.QDRANT_URL || "http://localhost:6333", apiKey: process.env.QDRANT_API_KEY });
  const base = process.env.QDRANT_COLLECTION || "council_of_ai_corpus";
  for (const collection of [base, `${base}_cohere`]) {
    if (!(await client.collectionExists(collection)).exists) continue;
    await client.delete(collection, { wait: true, filter: { must: [{ key: "source", match: { any: [LONG_NAME, GIBBERISH_NAME] } }] } });
  }
}

async function main() {
  rmSync(OUT_DIR, { recursive: true, force: true }); // don't accumulate PDFs from earlier runs
  console.log(`Generating PDFs (${PAGES} pages + gibberish)...`);
  const longPdf = textToPdf(LONG_NAME, buildLongText());
  const gibPdf = textToPdf(GIBBERISH_NAME, buildGibberishText());

  try {
    console.log("\nIngest");
    const long = await ingest(longPdf, LONG_NAME);
    check("long PDF ingests", long.ok && long.data.chunksUpserted > 20, JSON.stringify(long.data));
    console.log(`    long: ${long.data.chunksUpserted} chunks via ${long.data.embeddingProvider}`);
    const gib = await ingest(gibPdf, GIBBERISH_NAME);
    check("gibberish PDF ingests without error", gib.ok, JSON.stringify(gib.data));
    console.log(`    gibberish: ${gib.data.chunksUpserted} chunks`);

    console.log("\nNeedle retrieval from the long PDF (+ recorder trace)");
    let threadId: string | undefined;
    for (const n of NEEDLES) {
      const r = await chat({ message: n.q, threadId });
      threadId = r.data.threadId;
      check(`"${n.q}" -> ${n.answer}`, r.ok && String(r.data.reply).replace(/[‐-―]/g, "-").replace(/(\d),(?=\d{3})/g, "$1").includes(n.answer), r.data.reply ?? r.data.error);
      const nodes: string[] = (r.data.trace?.events ?? []).map((e: { node: string }) => e.node);
      check("trace records retrieve, generate, verify, finalize", ["retrieve", "generate", "verify", "finalize"].every((x) => nodes.includes(x)), nodes.join(","));
    }

    console.log("\nFollow-up rewriting");
    const f = await chat({ message: "What role does she hold at that depot?", threadId });
    const rewritten = f.data.trace?.events?.find((e: { node: string }) => e.node === "retrieve")?.detail?.query;
    check(`"What role does she hold at that depot?" is rewritten into a standalone query`, /Ilsa/.test(String(rewritten)), String(rewritten));
    check("follow-up answer resolves the pronoun (archivist)", f.ok && String(f.data.reply).toLowerCase().includes("archivist"), `${f.data.reply ?? f.data.error} (query: ${rewritten})`);

    console.log("\nGibberish robustness");
    const g = await chat({ message: `What does the passage "${gibberishWord()} ${gibberishWord()}" mean?`, threadId });
    check("gibberish query returns a reply (no crash)", g.ok && typeof g.data.reply === "string", JSON.stringify(g.data));
    console.log(`    reply: ${String(g.data.reply).slice(0, 120)}`);

    console.log("\nHistory");
    const list = await api("/api/chat");
    const mine = list.data.threads?.find((t: { id: string }) => t.id === threadId);
    check("thread listed in history, titled by first question", Boolean(mine) && mine.title === NEEDLES[0].q, JSON.stringify(list.data));
    const msgs = (await api(`/api/chat?threadId=${threadId}`)).data.messages;
    // 4 questions + replies = 8; a failed run keeps the user's question but has no reply.
    const expected = (f.ok ? 8 : 7) + (g.ok ? 2 : 1);
    check(`thread restores all ${expected} messages`, msgs.length === expected, String(msgs?.length));
    check("assistant messages carry their run trace", msgs.filter((m: { role: string; trace?: unknown }) => m.role === "assistant").every((m: { trace?: unknown }) => m.trace));
    const other = await fetch(`${BASE_URL}/api/chat?threadId=${threadId}`).then((r) => r.json());
    check("another session cannot read the thread", other.messages.length === 0);

    console.log("\nResume");
    const done = msgs.findLast((m: { trace?: unknown }) => m.trace).trace.runId;
    check("completed run is not resumable (404)", (await chat({ resumeRunId: done })).status === 404);
    check("unknown run id is rejected (404)", (await chat({ resumeRunId: "nope" })).status === 404);
    if (!g.ok) {
      const r = await chat({ resumeRunId: g.data.runId });
      check("failed gibberish run is recorded and resumable (not 404)", r.status !== 404, JSON.stringify(r.data));
    }
  } finally {
    await cleanup().catch((e) => console.log("cleanup failed:", e.message));
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main();
