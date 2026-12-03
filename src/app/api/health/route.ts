import { NextResponse } from "next/server";
import { dbPing } from "@/lib/db";
import { pingQdrant } from "@/lib/rag/vectorstore";

export const dynamic = "force-dynamic";

// Liveness/readiness for uptime monitors: the app's own DB and the vector store.
export async function GET() {
  const checks: Record<string, string> = {};
  try { dbPing(); checks.db = "ok"; } catch (e) { console.error("health: db", e); checks.db = "down"; }
  try { await pingQdrant(); checks.qdrant = "ok"; } catch (e) { console.error("health: qdrant", e); checks.qdrant = "down"; }
  const ok = Object.values(checks).every((v) => v === "ok");
  return NextResponse.json({ ok, checks }, { status: ok ? 200 : 503 });
}
