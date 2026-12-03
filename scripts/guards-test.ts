// Live test of document management + request guards against a running dev server:
// async ingest and job polling, re-ingest dedupe, document list/delete, upload and
// message size caps, rate limiting (429 + Retry-After), health and metrics, and --
// when APP_USER/APP_PASSWORD are set in the environment -- Basic auth.
// Needs: `npm run dev`, GOOGLE_API_KEY, Qdrant. No LLM generation tokens are used.
// NOTE: it deliberately trips the chat rate limiter, so wait ~1 minute before other tests.
// Run: npx tsx --env-file=.env.local scripts/guards-test.ts
import { writeFileSync, mkdtempSync } from "fs";
import { execFileSync } from "child_process";
import { tmpdir } from "os";
import { join } from "path";

const BASE = process.env.E2E_BASE_URL || "http://localhost:3000";
const AUTH = process.env.APP_USER && process.env.APP_PASSWORD ? "Basic " + Buffer.from(`${process.env.APP_USER}:${process.env.APP_PASSWORD}`).toString("base64") : null;
const NAME = `guards-test-${Math.floor(1000 + Math.random() * 9000)}.pdf`;

let passed = 0, failed = 0;
function check(name: string, ok: boolean, detail?: string) {
  console.log(`  [${ok ? "pass" : "FAIL"}] ${name}${!ok && detail ? ` -- ${detail}` : ""}`);
  if (ok) passed++; else failed++;
}
const call = (path: string, init: RequestInit = {}) =>
  fetch(`${BASE}${path}`, { ...init, headers: { ...init.headers, ...(AUTH && { authorization: AUTH }) } });
const upload = (name: string, bytes: Uint8Array<ArrayBuffer>, query = "") => {
  const form = new FormData();
  form.append("file", new Blob([bytes], { type: "application/pdf" }), name);
  return call(`/api/ingest${query}`, { method: "POST", body: form });
};
const docs = async () => ((await (await call("/api/documents")).json()).documents as { source: string; chunks: number }[]);

async function main() {
  const dir = mkdtempSync(join(tmpdir(), "guards-"));
  writeFileSync(join(dir, "t.txt"), `Guard test document ${NAME}. The vault code is zebra-${Math.random()}.\n`);
  const pdf = Uint8Array.from(execFileSync("cupsfilter", [join(dir, "t.txt")], { stdio: ["ignore", "pipe", "ignore"] }));

  try {
    if (AUTH) {
      console.log("\nAuth");
      check("no credentials -> 401", (await fetch(`${BASE}/api/documents`)).status === 401);
      check("wrong credentials -> 401", (await fetch(`${BASE}/api/documents`, { headers: { authorization: "Basic " + Buffer.from("x:y").toString("base64") } })).status === 401);
      check("valid credentials -> 200", (await call("/api/documents")).status === 200);
    } else console.log("\nAuth: skipped (APP_USER/APP_PASSWORD not set)");

    console.log("\nHealth and metrics");
    check("/api/health is ok", (await (await fetch(`${BASE}/api/health`)).json()).ok === true);
    const m = await (await call("/api/metrics")).json();
    check("/api/metrics returns run stats", typeof m.runs === "number" && "latencyMs" in m, JSON.stringify(m));

    console.log("\nAsync ingest and dedupe");
    const start = await upload(NAME, pdf, "?async=1");
    const { jobId } = await start.json();
    check("async ingest returns 202 + job id", start.status === 202 && Boolean(jobId));
    let job: { status: string; chunks: number } = { status: "queued", chunks: 0 };
    for (let i = 0; i < 80 && !["done", "error"].includes(job.status); i++) {
      await new Promise((r) => setTimeout(r, 1500));
      job = await (await call(`/api/ingest?jobId=${jobId}`)).json();
    }
    check("job completes", job.status === "done" && job.chunks > 0, JSON.stringify(job));
    const first = (await docs()).filter((d) => d.source === NAME);
    check("document is listed", first.length >= 1);
    const again = await upload(NAME, pdf);
    check("re-ingesting the same file succeeds", again.ok);
    const second = (await docs()).filter((d) => d.source === NAME);
    check("re-ingest replaces instead of duplicating", second.length === first.length && second[0].chunks === first[0].chunks, `${first[0]?.chunks} -> ${second[0]?.chunks}`);
    check("unknown job id is 404", (await call("/api/ingest?jobId=nope")).status === 404);

    console.log("\nSize caps");
    const big = await upload("big.pdf", new Uint8Array(21 * 1024 * 1024));
    check("oversized upload is rejected (413)", big.status === 413, String(big.status));
    const long = await call("/api/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message: "x".repeat(4001) }) });
    check("over-long chat message is rejected (413)", long.status === 413, String(long.status));

    console.log("\nDelete");
    check("DELETE removes the document", (await call(`/api/documents?source=${encodeURIComponent(NAME)}`, { method: "DELETE" })).ok && !(await docs()).some((d) => d.source === NAME));

    console.log("\nRate limit");
    let limited: Response | null = null;
    for (let i = 0; i < 40 && !limited; i++) {
      const r = await call("/api/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      if (r.status === 429) limited = r;
    }
    check("chat is rate limited with 429 + Retry-After", Boolean(limited) && Number(limited!.headers.get("retry-after")) > 0);
  } finally {
    await call(`/api/documents?source=${encodeURIComponent(NAME)}`, { method: "DELETE" }).catch(() => {});
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main();
