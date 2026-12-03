// Large eval: ~37 generated fictional documents + ~165 labeled questions (a third
// unanswerable) run through the live pipeline (real HTTP calls to /api/ingest and
// /api/chat). Categories: lookup, paraphrase, near-duplicate distractor, arithmetic,
// multi-hop, superseded facts, negation, prompt injection, follow-up, unanswerable
// (about the documents, must refuse), general-knowledge questions (must be routed to the
// general path and answered), plus questions about your real KB document.
//
// Resumable: results are cached in .data/eval/seed<N>.json, and each run only asks
// the questions that have no successful result yet. A provider rate limit (429) stops
// the run early; re-run the same command later to continue. Use --max N to cap a run.
//
// Requires: `npm run dev` running, GROQ_API_KEY + GOOGLE_API_KEY, Qdrant reachable.
// Run: npx tsx --env-file=.env.local scripts/evaluate.ts [--seed 1] [--max 40] [--no-real] [--fresh] [--tag name]
import { writeFileSync, readFileSync, mkdtempSync, mkdirSync, existsSync, rmSync } from "fs";
import { execFileSync } from "child_process";
import { tmpdir } from "os";
import { join } from "path";
import { QdrantClient } from "@qdrant/js-client-rest";
import { buildCorpus, realCases, TestCase } from "./eval-corpus";

const BASE_URL = process.env.EVAL_BASE_URL || "http://localhost:3000";
const RETRIEVAL_K = 5; // matches retrieve.ts's default top-k
const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
};
const SEED = Number(arg("--seed")) || 1;
const MAX = Number(arg("--max")) || Infinity;
// --tag keeps results from different models apart, e.g. --tag 20b when the server runs GROQ_MODEL=openai/gpt-oss-20b.
const TAG = arg("--tag") && !arg("--tag")!.startsWith("--") ? `-${arg("--tag")}` : "";
const RESULTS_FILE = join(process.cwd(), ".data", "eval", `seed${SEED}${TAG}.json`);

interface ClaimVerdict {
  claim: string;
  status: "supported" | "unsupported" | "partially_supported";
}

interface ChatResponse {
  reply: string;
  threadId: string;
  sources: { source: string }[];
  mode?: "kb" | "general";
  verification?: { claims: ClaimVerdict[] };
}

interface Result {
  id: string;
  category: string;
  refuse: boolean;
  correct: boolean;
  refused: boolean;
  routedOk: boolean; // went down the expected path (kb vs general)
  retrievalHit?: boolean;
  claims: ClaimVerdict[];
  reply: string;
}

// Normalizes cosmetic formatting the model applies: typographic hyphens and
// apostrophes, thousands-separator commas, and non-breaking spaces.
function normalizeForMatch(s: string): string {
  return s
    .replace(/[‐-―]/g, "-")
    .replace(/[‘’]/g, "'")
    .replace(/(\d),(\d{3})/g, "$1$2")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

const REFUSAL_PATTERN =
  /don't know|do not know|not aware|not sure|not familiar|no (?:relevant )?information|not (?:covered|found|specified|mentioned|stated|provided|available)|couldn't produce|cannot (?:find|determine)|can't (?:find|determine)/;

function makePdf(dir: string, id: string, text: string): string {
  const txtPath = join(dir, `${id}.txt`);
  const pdfPath = join(dir, `${id}.pdf`);
  writeFileSync(txtPath, `${text}\n`);
  writeFileSync(pdfPath, execFileSync("cupsfilter", [txtPath], { stdio: ["ignore", "pipe", "ignore"] }));
  return pdfPath;
}

async function ingestFile(path: string, filename: string): Promise<void> {
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(readFileSync(path))], { type: "application/pdf" }), filename);
  const res = await fetch(`${BASE_URL}/api/ingest`, { method: "POST", body: form });
  if (!res.ok) throw new Error(`Ingest of ${filename} failed: ${res.status} ${await res.text()}`);
}

async function chat(question: string, threadId?: string, cookie?: string) {
  const res = await fetch(`${BASE_URL}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(cookie && { cookie }) },
    body: JSON.stringify({ message: question, threadId }),
  });
  if (!res.ok) throw new Error(`Chat failed: ${res.status} ${await res.text()}`);
  const set = res.headers.get("set-cookie")?.split(";")[0];
  return { data: (await res.json()) as ChatResponse, cookie: set ?? cookie };
}

// Delete every point this script ever created (source starting with "eval-") so
// metrics reflect only this run's corpus. Real user content is untouched.
async function cleanupCollection(collection: string): Promise<void> {
  const client = new QdrantClient({ url: process.env.QDRANT_URL || "http://localhost:6333", apiKey: process.env.QDRANT_API_KEY });
  if (!(await client.collectionExists(collection)).exists) return;
  const staleIds: (string | number)[] = [];
  let offset: string | number | null | undefined;
  do {
    const page = await client.scroll(collection, { limit: 200, offset: offset ?? undefined, with_payload: true });
    for (const point of page.points) {
      const source = (point.payload as { source?: unknown })?.source;
      if (typeof source === "string" && source.startsWith("eval-")) staleIds.push(point.id);
    }
    offset = page.next_page_offset as string | number | null | undefined;
  } while (offset !== null && offset !== undefined);
  if (staleIds.length > 0) {
    await client.delete(collection, { points: staleIds, wait: true });
    console.log(`Cleaned up ${staleIds.length} fixture point(s).`);
  }
}

// Gemini and the Cohere fallback each keep their own collection.
async function cleanupEvalFixtures(): Promise<void> {
  const base = process.env.QDRANT_COLLECTION || "council_of_ai_corpus";
  for (const collection of [base, `${base}_cohere`]) await cleanupCollection(collection);
}

// A per-minute provider limit clears in seconds: wait and retry. A per-day limit won't, so let it surface.
async function withRateLimitRetry<T>(fn: () => Promise<T>, attempts = 4): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      const msg = String(err);
      const wait = msg.match(/try again in (?:(\d+)m)?([\d.]+)s/i);
      if (i >= attempts || !msg.includes("Chat failed: 429") || /per day|TPD|Daily/i.test(msg) || !wait) throw err;
      await new Promise((r) => setTimeout(r, Math.min((Number(wait[1] ?? 0) * 60 + Number(wait[2])) * 1000 + 1000, 65_000)));
    }
  }
}

const pct = (a: number, b: number) => (b === 0 ? "n/a" : `${((a / b) * 100).toFixed(1)}% (${a}/${b})`);
const bar = (done: number, total: number) => {
  const n = Math.round((done / total) * 30);
  return `[${"#".repeat(n)}${".".repeat(30 - n)}] ${done}/${total}`;
};

function summarize(results: Result[]) {
  const answerable = results.filter((r) => !r.refuse);
  const unanswerable = results.filter((r) => r.refuse);
  // Wrong confident answers = ground-truth hallucinations: a wrong answer to an
  // answerable question that isn't a refusal, or any non-refusal to an unanswerable one.
  const hallucinated = results.filter((r) => !r.correct && !(r.refused && !r.refuse));
  const flagged = (r: Result) => r.claims.some((cl) => cl.status !== "supported");
  const missed = hallucinated.filter((r) => !flagged(r));
  const claims = results.flatMap((r) => r.claims);
  const retr = results.filter((r) => r.retrievalHit !== undefined);

  console.log("\n=== Accuracy by category ===");
  for (const cat of [...new Set(results.map((r) => r.category))]) {
    const rs = results.filter((r) => r.category === cat);
    console.log(`  ${cat.padEnd(18)} ${pct(rs.filter((r) => r.correct).length, rs.length)}`);
  }
  console.log(`\n=== Results over ${results.length} questions ===`);
  console.log(`Retrieval hit rate@${RETRIEVAL_K}:   ${pct(retr.filter((r) => r.retrievalHit).length, retr.length)}`);
  console.log(`Routing accuracy:          ${pct(results.filter((r) => r.routedOk).length, results.length)}  (kb vs general path)`);
  console.log(`Overall accuracy:          ${pct(results.filter((r) => r.correct).length, results.length)}`);
  console.log(`Answerable accuracy:       ${pct(answerable.filter((r) => r.correct).length, answerable.length)}`);
  console.log(`False refusals:            ${pct(answerable.filter((r) => r.refused && !r.correct).length, answerable.length)}`);
  console.log(`Correct abstention:        ${pct(unanswerable.filter((r) => r.correct).length, unanswerable.length)}`);
  console.log(`Groundedness (claims):     ${pct(claims.filter((c) => c.status === "supported").length, claims.length)}`);
  console.log(`Hallucinated answers:      ${pct(hallucinated.length, results.length)}  (wrong, confident answers)`);
  console.log(`Verifier misses:           ${pct(missed.length, hallucinated.length)}  (hallucinations shipped with every claim "supported")`);
  for (const r of results.filter((r) => !r.routedOk)) console.log(`  MISROUTED ${r.category}/${r.id}: ${r.reply.slice(0, 100)}`);
  for (const r of results.filter((r) => !r.correct)) console.log(`  WRONG ${r.category}/${r.id}${flagged(r) ? " (flagged)" : " (NOT flagged)"}: ${r.reply.slice(0, 140)}`);
}

async function main() {
  const { docs, cases: generated } = buildCorpus(SEED);
  const cases: TestCase[] = [...generated, ...(process.argv.includes("--no-real") ? [] : realCases)];
  if (process.argv.includes("--fresh")) rmSync(RESULTS_FILE, { force: true });
  mkdirSync(join(process.cwd(), ".data", "eval"), { recursive: true });
  const done: Record<string, Result> = existsSync(RESULTS_FILE) ? JSON.parse(readFileSync(RESULTS_FILE, "utf8")) : {};
  // Interleave categories so a run cut short by a quota still covers every category.
  const byCat = new Map<string, TestCase[]>();
  for (const c of cases.filter((c) => !done[c.id])) byCat.set(c.category, [...(byCat.get(c.category) ?? []), c]);
  const pending: TestCase[] = [];
  for (let i = 0; pending.length < cases.length; i++) {
    const row = [...byCat.values()].map((l) => l[i]).filter(Boolean);
    if (row.length === 0) break;
    pending.push(...row);
  }
  pending.splice(MAX);
  console.log(`Seed ${SEED}: ${cases.length} questions (${cases.filter((c) => c.refuse).length} unanswerable), ${Object.keys(done).length} already done, ${pending.length} to ask.\n`);

  if (pending.length > 0) {
    const fileOf = (key: string) => (key.startsWith("@") ? key.slice(1) : `eval-${key}.pdf`);
    const tmpDir = mkdtempSync(join(tmpdir(), "council-eval-"));
    await cleanupEvalFixtures();
    console.log(`Ingesting ${Object.keys(docs).length} fixtures...`);
    for (const [key, text] of Object.entries(docs)) await ingestFile(makePdf(tmpDir, key, text), fileOf(key));

    console.log("Asking questions...");
    let asked = 0;
    for (const c of pending) {
      try {
        let threadId: string | undefined;
        let cookie: string | undefined;
        for (const q of c.prior ?? []) {
          const r = await chat(q, threadId, cookie);
          threadId = r.data.threadId;
          cookie = r.cookie;
        }
        const { data } = await withRateLimitRetry(() => chat(c.question, threadId, cookie));
        const reply = normalizeForMatch(data.reply ?? "");
        const sourceNames = data.sources?.map((s) => s.source) ?? [];
        const refused = REFUSAL_PATTERN.test(reply);
        const hasAll = (c.all ?? []).every((s) => reply.includes(s.toLowerCase()));
        const hasAny = !c.anyOf || c.anyOf.some((s) => reply.includes(s.toLowerCase()));
        const forbidden = (c.forbid ?? []).some((s) => reply.includes(s.toLowerCase()));
        // A refusal may mention a forbidden name while declining ("sources only name the CEO"), so forbid only counts for real answers.
        const correct = c.refuse ? refused : !forbidden && hasAll && hasAny;
        done[c.id] = {
          id: c.id, category: c.category, refuse: Boolean(c.refuse), correct, refused,
          routedOk: (data.mode ?? "kb") === (c.mode ?? "kb"),
          retrievalHit: c.docs ? c.docs.every((k) => sourceNames.includes(fileOf(k))) : undefined,
          claims: data.verification?.claims ?? [], reply,
        };
        writeFileSync(RESULTS_FILE, JSON.stringify(done));
        console.log(`${bar(++asked, pending.length)} [${correct ? "ok " : "BAD"}] ${c.category}/${c.id}`);
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        console.log(`${bar(++asked, pending.length)} [ERR] ${c.id}: ${error.slice(0, 120)}`);
        if (error.includes("Chat failed: 429")) {
          console.log("Rate limit hit; stopping. Re-run the same command later to continue.");
          break;
        }
      }
    }
  }

  const results = cases.map((c) => done[c.id]).filter(Boolean);
  if (results.length > 0) summarize(results);
  console.log(`\nCoverage: ${bar(results.length, cases.length)} questions have results.`);
}

// Always remove this run's fixtures afterwards, so they never linger in the real knowledge base.
main()
  .catch((err) => {
    console.error("FATAL:", err);
    process.exitCode = 1;
  })
  .finally(() => cleanupEvalFixtures().catch((e) => console.error("cleanup failed:", e)));
