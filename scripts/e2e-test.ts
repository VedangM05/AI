// End-to-end test suite for the RAG pipeline. Hits a running dev server's real
// HTTP API (/api/ingest, /api/chat) -- exercises route handlers, the LangGraph
// retrieve->generate graph, Qdrant, and the live Groq/Gemini providers together.
//
// Requires: `npm run dev` running, GROQ_API_KEY + GOOGLE_API_KEY configured, and
// Qdrant reachable at QDRANT_URL/QDRANT_API_KEY (needed directly, not just via the
// app, to clean up this script's own fixtures -- run with --env-file=.env.local).
//
// Run: npx tsx --env-file=.env.local scripts/e2e-test.ts
import { readFileSync, writeFileSync, mkdtempSync } from "fs";
import { execFileSync } from "child_process";
import { tmpdir } from "os";
import { join } from "path";
import { QdrantClient } from "@qdrant/js-client-rest";

const BASE_URL = process.env.E2E_BASE_URL || "http://localhost:3000";

let passed = 0;
let failed = 0;

function check(name: string, condition: boolean, detail?: string) {
  if (condition) {
    console.log(`  [pass] ${name}`);
    passed++;
  } else {
    console.log(`  [FAIL] ${name}${detail ? ` -- ${detail}` : ""}`);
    failed++;
  }
}

// A per-run unique code and filename, so this run's fact/source can't collide
// with duplicate content left in the shared Qdrant collection by earlier runs.
const SECRET_CODE = `ORCA-${Math.floor(1000 + Math.random() * 9000)}`;
const PDF_FILENAME = `e2e-secret-${Math.floor(1000 + Math.random() * 9000)}.pdf`;

// Builds a real PDF via macOS's cupsfilter (text -> PDF) rather than hand-rolling
// PDF bytes, so a malformed-PDF bug can't masquerade as a pipeline failure.
function makeTestPdf(dir: string): string {
  const txtPath = join(dir, "e2e-test.txt");
  const pdfPath = join(dir, "e2e-test.pdf");
  writeFileSync(txtPath, `The secret launch code for Project Ponytail is ${SECRET_CODE}.\n`);
  const pdfBytes = execFileSync("cupsfilter", [txtPath]);
  writeFileSync(pdfPath, pdfBytes);
  return pdfPath;
}

// All this script's fixtures follow the same sentence template across runs, so
// they cluster tightly in embedding space -- a leftover fixture from an earlier
// run can land in this run's top-k and get cited over the fresh one (this
// happened in practice: see the git history of this file). Delete every point
// this script itself has ever created (payload.source starting with "e2e-secret-"
// or the legacy fixed "e2e-secret.pdf") before ingesting this run's fixture. Real
// user-ingested content (different filenames) is untouched.
async function cleanupCollection(collection: string): Promise<void> {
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
      if (typeof source === "string" && (source === "e2e-secret.pdf" || source.startsWith("e2e-secret-"))) {
        staleIds.push(point.id);
      }
    }
    offset = page.next_page_offset as string | number | null | undefined;
  } while (offset !== null && offset !== undefined);

  if (staleIds.length > 0) {
    await client.delete(collection, { points: staleIds, wait: true });
    console.log(`Cleaned up ${staleIds.length} point(s) from previous e2e runs.`);
  }
}

// Gemini and the Cohere fallback each keep their own collection, and a fixture can
// land in either depending on which embedding provider was healthy.
async function cleanupOwnFixtures(): Promise<void> {
  const base = process.env.QDRANT_COLLECTION || "council_of_ai_corpus";
  for (const collection of [base, `${base}_cohere`]) await cleanupCollection(collection);
}

// The model sometimes renders a non-breaking hyphen (U+2011) instead of ASCII '-'.
function normalizeDashes(s: string): string {
  return s.replace(/[‐-―]/g, "-");
}

async function ingestFile(path: string, filename: string, mimeType: string) {
  const buffer = readFileSync(path);
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(buffer)], { type: mimeType }), filename);
  const res = await fetch(`${BASE_URL}/api/ingest`, { method: "POST", body: form });
  const data = await res.json();
  return { ok: res.ok, data };
}

async function chat(message: string, extra: object = {}) {
  const res = await fetch(`${BASE_URL}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message, ...extra }),
  });
  const data = await res.json();
  return { ok: res.ok, data };
}

async function main() {
  console.log(`Running E2E suite against ${BASE_URL}\n`);

  await cleanupOwnFixtures();

  const tmpDir = mkdtempSync(join(tmpdir(), "council-e2e-"));
  const pdfPath = makeTestPdf(tmpDir);

  console.log("Ingestion:");
  const pdfIngest = await ingestFile(pdfPath, PDF_FILENAME, "application/pdf");
  check("PDF ingest returns 200", pdfIngest.ok, JSON.stringify(pdfIngest.data));
  check("PDF ingest reports type=text", pdfIngest.data.type === "text");
  check("PDF ingest upserted at least 1 chunk", pdfIngest.data.chunksUpserted >= 1);

  console.log("\nGrounded generation (in-corpus):");
  const secretAnswer = await chat("What is the secret launch code for Project Ponytail?");
  check("chat returns 200", secretAnswer.ok, JSON.stringify(secretAnswer.data));
  check(
    `answer contains the correct fact (${SECRET_CODE})`,
    typeof secretAnswer.data.reply === "string" &&
      normalizeDashes(secretAnswer.data.reply).includes(SECRET_CODE),
    secretAnswer.data.reply
  );
  const topSource = secretAnswer.data.sources?.[0];
  check(
    "top cited source is the ingested PDF",
    topSource?.source === PDF_FILENAME,
    JSON.stringify(topSource)
  );
  check(
    "cited source text contains the fact",
    normalizeDashes(topSource?.text ?? "").includes(SECRET_CODE)
  );

  console.log("\nGuardrail (question about the documents that they don't answer):");
  const missing = await chat("Who is the chief financial officer of Project Ponytail?");
  check("chat returns 200", missing.ok, JSON.stringify(missing.data));
  check("routed to the strict documents path", missing.data.mode === "kb", String(missing.data.mode));
  check(
    "refuses instead of inventing a name",
    typeof missing.data.reply === "string" && /don.t know|no information|not (?:specified|mentioned|stated|provided)|couldn.t produce/i.test(missing.data.reply),
    missing.data.reply
  );

  console.log("\nGeneral knowledge (not about the documents):");
  const general = await chat("What is the capital of France?");
  check("chat returns 200", general.ok, JSON.stringify(general.data));
  check("routed to the general path", general.data.mode === "general", String(general.data.mode));
  check("answers from general knowledge (Paris)", /paris/i.test(general.data.reply ?? ""), general.data.reply);
  check("shows no document sources for it", general.data.sources?.length === 0, JSON.stringify(general.data.sources?.length));

  console.log("\nStrict mode (documents only):");
  const strictGeneral = await chat("What is the capital of France?", { strict: true });
  check("chat returns 200", strictGeneral.ok, JSON.stringify(strictGeneral.data));
  check("strict mode takes the documents path", strictGeneral.data.mode === "kb", String(strictGeneral.data.mode));
  check("strict mode does not answer from general knowledge", !/paris/i.test(strictGeneral.data.reply ?? ""), strictGeneral.data.reply);
  const strictInCorpus = await chat("What is the secret launch code for Project Ponytail?", { strict: true });
  check("strict mode still answers document questions", normalizeDashes(strictInCorpus.data.reply ?? "").includes(SECRET_CODE), strictInCorpus.data.reply);

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

// Always remove this run's fixtures afterwards, so they never linger in the real knowledge base.
main()
  .catch((err) => {
    console.error("FATAL:", err);
    process.exitCode = 1;
  })
  .finally(() => cleanupOwnFixtures().catch((e) => console.error("cleanup failed:", e)));
