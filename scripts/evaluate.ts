// Phase 3 eval script: runs a small hand-built, labeled Q&A set through the live
// pipeline (real HTTP calls to /api/ingest and /api/chat, same as e2e-test.ts) and
// reports four metrics: Retrieval Precision@k, Groundedness Score, Hallucination
// Rate, and end-to-end QA accuracy.
//
// Requires: `npm run dev` running, GROQ_API_KEY + GOOGLE_API_KEY configured, and
// Qdrant reachable at QDRANT_URL/QDRANT_API_KEY. Needs those Qdrant env vars
// directly (not just via the app) to clean up its own fixtures -- run it with
// --env-file=.env.local.
//
// Run: npx tsx --env-file=.env.local scripts/evaluate.ts
import { writeFileSync, readFileSync, mkdtempSync } from "fs";
import { execFileSync } from "child_process";
import { tmpdir } from "os";
import { join } from "path";
import { QdrantClient } from "@qdrant/js-client-rest";

const BASE_URL = process.env.EVAL_BASE_URL || "http://localhost:3000";
const RETRIEVAL_K = 5; // matches retrieve.ts's default top-k

interface ClaimVerdict {
  claim: string;
  status: "supported" | "unsupported" | "partially_supported";
}

interface ChatResponse {
  reply: string;
  sources: { source: string }[];
  verification?: { claims: ClaimVerdict[] };
}

interface TestCase {
  id: string;
  documentText?: string;
  question: string;
  expectedSource?: string;
  expectedAnswerContains?: string;
  expectRefusal?: boolean;
}

// Normalizes cosmetic formatting the model applies (non-breaking hyphens, and
// thousands-separator commas in numbers like "2,002") so substring checks against
// the raw fact aren't fooled by correct answers rendered slightly differently.
function normalizeForMatch(s: string): string {
  return s.replace(/[‐-―]/g, "-").replace(/(\d),(\d{3})/g, "$1$2");
}

function rand4(): string {
  return String(Math.floor(1000 + Math.random() * 9000));
}

// Qdrant isn't wiped between runs, and each eval run injects a *different* random
// fact into a document. If every run used the same filename (e.g. "eval-revenue.pdf"),
// the collection would accumulate multiple documents under that name with
// conflicting facts, and retrieval could surface an older run's duplicate instead
// of this run's fixture -- silently corrupting the metrics. A per-run suffix on
// every fixture's filename keeps each run's expected source unambiguous.
function buildTestCases(): TestCase[] {
  const runId = rand4();
  const revenue = rand4();
  const height = rand4();
  const temp = rand4();
  const asteroid = rand4();
  return [
    {
      id: "revenue",
      documentText: `Nimbus Robotics reported quarterly revenue of $${revenue} thousand for Q3, driven by growth in the warehouse automation division.`,
      question: "What was Nimbus Robotics' Q3 revenue?",
      expectedSource: `eval-revenue-${runId}.pdf`,
      expectedAnswerContains: `${revenue}`,
    },
    {
      id: "height",
      documentText: `The Aurelia Tower stands ${height} meters tall, making it the tallest building completed in the region this decade.`,
      question: "How tall is the Aurelia Tower?",
      expectedSource: `eval-height-${runId}.pdf`,
      expectedAnswerContains: `${height}`,
    },
    {
      id: "temp",
      documentText: `The experimental alloy Vantablack-${temp} begins to soften at ${temp} degrees Celsius under laboratory conditions.`,
      question: `At what temperature does Vantablack-${temp} begin to soften?`,
      expectedSource: `eval-temp-${runId}.pdf`,
      expectedAnswerContains: `${temp}`,
    },
    {
      id: "asteroid",
      documentText: `Asteroid designation KX-${asteroid} was first observed by the Rutherford Observatory and has an orbital period of ${asteroid} days.`,
      question: `What is the orbital period of asteroid KX-${asteroid}?`,
      expectedSource: `eval-asteroid-${runId}.pdf`,
      expectedAnswerContains: `${asteroid}`,
    },
    {
      id: "out-of-corpus",
      question: "What is the tallest mountain on Mars?",
      expectRefusal: true,
    },
  ];
}

function makePdf(dir: string, id: string, text: string): string {
  const txtPath = join(dir, `${id}.txt`);
  const pdfPath = join(dir, `${id}.pdf`);
  writeFileSync(txtPath, `${text}\n`);
  const pdfBytes = execFileSync("cupsfilter", [txtPath]);
  writeFileSync(pdfPath, pdfBytes);
  return pdfPath;
}

async function ingestFile(path: string, filename: string): Promise<void> {
  const buffer = readFileSync(path);
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(buffer)], { type: "application/pdf" }), filename);
  const res = await fetch(`${BASE_URL}/api/ingest`, { method: "POST", body: form });
  if (!res.ok) {
    throw new Error(`Ingest of ${filename} failed: ${res.status} ${await res.text()}`);
  }
}

async function chat(question: string): Promise<ChatResponse> {
  const res = await fetch(`${BASE_URL}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: question }] }),
  });
  if (!res.ok) {
    throw new Error(`Chat failed: ${res.status} ${await res.text()}`);
  }
  return res.json();
}

const REFUSAL_PATTERN = /don't know|do not know|no (relevant )?information|not (covered|found) in/i;

// All eval fixtures share a very similar sentence template ("X stands Y meters
// tall", "X softens at Y degrees", ...), so they cluster tightly in embedding
// space -- a leftover fixture from an earlier eval run can easily end up in this
// run's top-k and get reported as a genuine conflict. Delete every point this
// script itself has ever created (payload.source starting with "eval-") before
// ingesting this run's fixtures, so metrics reflect only this run's corpus. Real
// user-ingested content (different filenames) is untouched.
async function cleanupEvalFixtures(): Promise<void> {
  const collection = process.env.QDRANT_COLLECTION || "council_of_ai_corpus";
  const client = new QdrantClient({
    url: process.env.QDRANT_URL || "http://localhost:6333",
    apiKey: process.env.QDRANT_API_KEY,
  });

  const { exists } = await client.collectionExists(collection);
  if (!exists) return;

  const staleIds: (string | number)[] = [];
  let offset: string | number | null | undefined;
  do {
    const page = await client.scroll(collection, { limit: 200, offset: offset ?? undefined, with_payload: true });
    for (const point of page.points) {
      const source = (point.payload as { source?: unknown })?.source;
      if (typeof source === "string" && source.startsWith("eval-")) {
        staleIds.push(point.id);
      }
    }
    offset = page.next_page_offset as string | number | null | undefined;
  } while (offset !== null && offset !== undefined);

  if (staleIds.length > 0) {
    await client.delete(collection, { points: staleIds, wait: true });
    console.log(`Cleaned up ${staleIds.length} point(s) from previous eval runs.`);
  }
}

async function main() {
  console.log(`Running eval suite against ${BASE_URL}\n`);
  const cases = buildTestCases();
  const tmpDir = mkdtempSync(join(tmpdir(), "council-eval-"));

  await cleanupEvalFixtures();

  console.log("Ingesting fixtures...");
  for (const c of cases) {
    if (!c.documentText || !c.expectedSource) continue;
    const pdfPath = makePdf(tmpDir, c.id, c.documentText);
    await ingestFile(pdfPath, c.expectedSource);
    console.log(`  ingested ${c.expectedSource}`);
  }

  console.log("\nAsking questions...");
  let retrievalHits = 0;
  let retrievalCases = 0;
  let totalClaims = 0;
  let supportedClaims = 0;
  let hallucinatedAnswers = 0;
  let correctAnswers = 0;

  for (const c of cases) {
    const response = await chat(c.question);
    const reply = normalizeForMatch(response.reply ?? "");
    const sourceNames = response.sources?.map((s) => s.source) ?? [];
    const claims = response.verification?.claims ?? [];

    // Retrieval Precision@k: does the expected document appear in the top-k
    // retrieved sources for questions that have one?
    if (c.expectedSource) {
      retrievalCases++;
      const hit = sourceNames.includes(c.expectedSource);
      if (hit) retrievalHits++;
      console.log(`  [${c.id}] retrieval: ${hit ? "hit" : "MISS"} (${sourceNames.join(", ") || "none"})`);
    }

    // Groundedness / hallucination, from the verification pass on the final answer.
    totalClaims += claims.length;
    supportedClaims += claims.filter((cl) => cl.status === "supported").length;
    const hasUnsupported = claims.some((cl) => cl.status !== "supported");
    if (hasUnsupported) hallucinatedAnswers++;

    // End-to-end QA accuracy.
    const correct = c.expectRefusal
      ? REFUSAL_PATTERN.test(reply)
      : Boolean(c.expectedAnswerContains && reply.includes(c.expectedAnswerContains));
    if (correct) correctAnswers++;
    console.log(`  [${c.id}] answer ${correct ? "correct" : "WRONG"}: ${reply.slice(0, 100)}`);
  }

  const retrievalPrecision = retrievalCases === 0 ? 1 : retrievalHits / retrievalCases;
  const groundednessScore = totalClaims === 0 ? 1 : supportedClaims / totalClaims;
  const hallucinationRate = hallucinatedAnswers / cases.length;
  const qaAccuracy = correctAnswers / cases.length;

  console.log("\n=== Results ===");
  console.log(`Retrieval Precision@${RETRIEVAL_K}: ${(retrievalPrecision * 100).toFixed(1)}% (${retrievalHits}/${retrievalCases})`);
  console.log(`Groundedness Score:      ${(groundednessScore * 100).toFixed(1)}% (${supportedClaims}/${totalClaims} claims)`);
  console.log(`Hallucination Rate:      ${(hallucinationRate * 100).toFixed(1)}% (${hallucinatedAnswers}/${cases.length} answers)`);
  console.log(`End-to-end QA Accuracy:  ${(qaAccuracy * 100).toFixed(1)}% (${correctAnswers}/${cases.length})`);
}

main().catch((err) => {
  console.error("FATAL:", err);
  process.exit(1);
});
