import { timingSafeEqual } from "crypto";

// Fixed-window in-memory rate limiter. Per-process: fine for the single-instance
// deployment this project targets; swap for Redis if it ever scales out.
const buckets = new Map<string, { count: number; resetAt: number }>();

export function rateLimit(key: string, limit: number, windowMs: number, now = Date.now()): { ok: boolean; retryAfterSec: number } {
  const b = buckets.get(key);
  if (!b || now >= b.resetAt) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return { ok: true, retryAfterSec: 0 };
  }
  b.count++;
  return { ok: b.count <= limit, retryAfterSec: Math.ceil((b.resetAt - now) / 1000) };
}

// X-Forwarded-For is client-controlled unless a trusted proxy sets it, so it is only
// used when TRUST_PROXY=1. Otherwise every client shares one bucket (limits become global,
// which is safe, just coarser).
export function clientKey(req: Request): string {
  if (process.env.TRUST_PROXY !== "1") return "shared";
  return req.headers.get("x-forwarded-for")?.split(",")[0].trim() || "shared";
}

// HTTP Basic auth, enabled only when both APP_USER and APP_PASSWORD are set.
export function basicAuthOk(header: string | null, user?: string, password?: string): boolean {
  if (!user || !password) return true; // auth disabled
  if (!header?.startsWith("Basic ")) return false;
  const given = Buffer.from(header.slice(6), "base64");
  const want = Buffer.from(`${user}:${password}`);
  return given.length === want.length && timingSafeEqual(given, want);
}

// Provider 429 messages say e.g. "Please try again in 4m42.096s".
export function retryAfterSeconds(message: string): number | undefined {
  const m = message.match(/try again in (?:(\d+)h)?(?:(\d+)m)?([\d.]+)s/i);
  return m ? Math.ceil(Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3])) : undefined;
}

export const MAX_MESSAGE_CHARS = 4000;
export const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_MB ?? 20) * 1024 * 1024;
