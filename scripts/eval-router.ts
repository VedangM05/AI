// Router eval: does the kb-vs-general decision send each question down the right path?
// Uses the real KB for retrieval and calls the classifier directly, so a provider
// failure is counted as an error instead of silently passing as "kb".
// Needs Qdrant, embeddings, and the router's LLM (Groq by default; --gemini to use flash-lite).
// Run: npx tsx --env-file=.env.local scripts/eval-router.ts [--gemini]
import { retrieve } from "../src/lib/rag/retrieve";
import { classifyQuestion, Mode } from "../src/lib/rag/route";

const CASES: [string, Mode][] = [
  ["What is the tallest mountain on Mars?", "general"], ["Which country won the 2010 FIFA World Cup?", "general"],
  ["What is the capital of Mongolia?", "general"], ["Who painted the Mona Lisa?", "general"],
  ["How do I reverse a list in Python?", "general"], ["What is the speed of light in a vacuum?", "general"],
  ["What is 17 multiplied by 23?", "general"], ["Tell me a joke", "general"],
  ["What is Vedang's GPA?", "kb"], ["What did the F1 project achieve?", "kb"], ["What are my skills?", "kb"],
  ["Which database does the Council of AI project use?", "kb"], ["Summarize this document", "kb"], ["What is the NVIDIA grant for?", "kb"],
];

async function main() {
  const config = process.argv.includes("--gemini") ? ({ type: "gemini", model: "gemini-3.5-flash-lite", temperature: 0 } as const) : undefined;
  let ok = 0, errors = 0;
  for (const [q, want] of CASES) {
    try {
      if (config) await new Promise((r) => setTimeout(r, 4500)); // Gemini free tier: 15 requests/minute
      const got = await classifyQuestion(q, await retrieve(q, 5), config);
      if (got === want) ok++;
      console.log(`  [${got === want ? "ok " : "BAD"}] want ${want.padEnd(7)} got ${got.padEnd(7)} ${q}`);
    } catch (e) {
      errors++;
      console.log(`  [ERR] ${q}: ${String(e).slice(0, 100)}`);
    }
  }
  console.log(`\nRouting: ${ok}/${CASES.length - errors} correct${errors ? `, ${errors} errored (excluded)` : ""}`);
  process.exitCode = errors || ok < CASES.length - errors ? 1 : 0;
}
main();
