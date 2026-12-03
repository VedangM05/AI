import { NextRequest, NextResponse } from "next/server";
import { rateLimit, clientKey } from "@/lib/guard";
import { listDocuments, deleteBySource } from "@/lib/rag/vectorstore";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    return NextResponse.json({ documents: await listDocuments() });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Failed to list documents" }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  if (!rateLimit(`delete:${clientKey(req)}`, 30, 60_000).ok) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  const source = req.nextUrl.searchParams.get("source");
  if (!source) return NextResponse.json({ error: "Missing 'source' query parameter." }, { status: 400 });
  try {
    await deleteBySource(source);
    return NextResponse.json({ deleted: source });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Delete failed" }, { status: 500 });
  }
}
