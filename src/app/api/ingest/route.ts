import { NextResponse } from "next/server";
import path from "path";
import { ingestBuffer, ingestCorpusDir } from "@/lib/rag/ingest";

export const dynamic = "force-dynamic";

const CORPUS_DIR = path.join(process.cwd(), "corpus");

export async function POST(req: Request) {
  try {
    const contentType = req.headers.get("content-type") || "";

    if (contentType.includes("multipart/form-data")) {
      const formData = await req.formData();
      const file = formData.get("file");
      if (!(file instanceof File)) {
        return NextResponse.json({ error: "Missing 'file' in form data." }, { status: 400 });
      }
      const buffer = Buffer.from(await file.arrayBuffer());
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
