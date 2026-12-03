import { NextRequest, NextResponse } from "next/server";
import { runMetrics } from "@/lib/db";

export const dynamic = "force-dynamic";

// Run health over the last `hours` (default 24): volume, errors, latency, regenerations, refusals.
export function GET(req: NextRequest) {
  const hours = Number(req.nextUrl.searchParams.get("hours")) || 24;
  return NextResponse.json({ hours, ...runMetrics(Date.now() - hours * 3_600_000) });
}
