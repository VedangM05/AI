import { NextResponse } from "next/server";
import path from "path";
import { ingestBuffer, ingestCorpusDir } from "@/lib/rag/ingest";
import { rateLimit, clientKey, MAX_UPLOAD_BYTES } from "@/lib/guard";
import { createIngestJob, updateIngestJob, getIngestJob } from "@/lib/db";

export const dynamic = "force-dynamic";

const CORPUS_DIR = path.join(process.cwd(), "corpus");

// Poll a background ingest started with POST /api/ingest?async=1.
export async function GET(req: Request) {
  const jobId = new URL(req.url).searchParams.get("jobId");
  const job = jobId ? getIngestJob(jobId) : null;
  return job ? NextResponse.json(job) : NextResponse.json({ error: "Unknown job." }, { status: 404 });
}

export async function POST(req: Request) {
  try {
    const contentType = req.headers.get("content-type") || "";

    if (contentType.includes("multipart/form-data")) {
      const rl = rateLimit(`ingest:${clientKey(req)}`, Number(process.env.INGEST_PER_HOUR ?? 30), 3_600_000);
      if (!rl.ok) return NextResponse.json({ error: "Too many uploads. Try again later." }, { status: 429, headers: { "Retry-After": String(rl.retryAfterSec) } });
      if (Number(req.headers.get("content-length") ?? 0) > MAX_UPLOAD_BYTES) {
        return NextResponse.json({ error: `File too large (max ${MAX_UPLOAD_BYTES / 1024 / 1024} MB).` }, { status: 413 });
      }
      const formData = await req.formData();
      const file = formData.get("file");
      if (!(file instanceof File)) {
        return NextResponse.json({ error: "Missing 'file' in form data." }, { status: 400 });
      }
      if (file.size > MAX_UPLOAD_BYTES) {
        return NextResponse.json({ error: `File too large (max ${MAX_UPLOAD_BYTES / 1024 / 1024} MB).` }, { status: 413 });
      }
      const buffer = Buffer.from(await file.arrayBuffer());
      // ?async=1: return a job id immediately and ingest in the background (a persistent
      // Node server keeps running after the response; poll GET /api/ingest?jobId=).
      if (new URL(req.url).searchParams.get("async") === "1") {
        const jobId = createIngestJob(file.name);
        void (async () => {
          try {
            updateIngestJob(jobId, "running");
            updateIngestJob(jobId, "done", (await ingestBuffer(buffer, file.name)).chunksUpserted);
          } catch (err) {
            updateIngestJob(jobId, "error", undefined, err instanceof Error ? err.message : String(err));
          }
        })();
        return NextResponse.json({ jobId }, { status: 202 });
      }
      const result = await ingestBuffer(buffer, file.name);
      return NextResponse.json(result);
    }

    const summary = await ingestCorpusDir(CORPUS_DIR);
    return NextResponse.json(summary);
  } catch (err) {
    console.error("/api/ingest error", err);
    const message = err instanceof Error ? err.message : "Ingestion failed";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
