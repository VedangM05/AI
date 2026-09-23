// End-to-end test suite for the RAG pipeline. Hits a running dev server's real
// HTTP API (/api/ingest, /api/chat) -- exercises route handlers, the LangGraph
// retrieve->generate graph, Qdrant, and the live Groq/Gemini providers together.
//
// Requires: `npm run dev` running, GROQ_API_KEY + GOOGLE_API_KEY configured, and
// Qdrant reachable at QDRANT_URL. Ingestion is not idempotent (each run adds new
// points), so repeated runs slightly grow the collection; that doesn't affect the
// assertions below, which check content, not point count.
//
// Run: npx tsx scripts/e2e-test.ts
import { readFileSync, writeFileSync, mkdtempSync } from "fs";
import { execFileSync } from "child_process";
import { tmpdir } from "os";
import { join } from "path";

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

// A per-run unique code, so this run's fact can't collide with duplicate content
// left in the shared Qdrant collection by earlier runs.
const SECRET_CODE = `ORCA-${Math.floor(1000 + Math.random() * 9000)}`;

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

async function chat(message: string) {
  const res = await fetch(`${BASE_URL}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: message }] }),
  });
  const data = await res.json();
  return { ok: res.ok, data };
}

async function main() {
  console.log(`Running E2E suite against ${BASE_URL}\n`);

  const tmpDir = mkdtempSync(join(tmpdir(), "council-e2e-"));
  const pdfPath = makeTestPdf(tmpDir);

  console.log("Ingestion:");
  const pdfIngest = await ingestFile(pdfPath, "e2e-secret.pdf", "application/pdf");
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
    topSource?.source === "e2e-secret.pdf",
    JSON.stringify(topSource)
  );
  check(
    "cited source text contains the fact",
    normalizeDashes(topSource?.text ?? "").includes(SECRET_CODE)
  );

  console.log("\nGuardrail (out-of-corpus question):");
  const offTopic = await chat("What is the capital of France?");
  check("chat returns 200", offTopic.ok, JSON.stringify(offTopic.data));
  check(
    "does not fabricate an answer (no 'Paris')",
    typeof offTopic.data.reply === "string" && !/paris/i.test(offTopic.data.reply),
    offTopic.data.reply
  );

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error("FATAL:", err);
  process.exit(1);
});
