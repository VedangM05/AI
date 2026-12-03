import { NextRequest, NextResponse } from "next/server";
import { basicAuthOk } from "@/lib/guard";

// Optional access control: set APP_USER and APP_PASSWORD to require HTTP Basic auth on
// every page and API route (the browser shows its native login prompt). /api/health
// stays open so uptime monitors work.
export function proxy(req: NextRequest) {
  if (req.nextUrl.pathname === "/api/health") return NextResponse.next();
  if (basicAuthOk(req.headers.get("authorization"), process.env.APP_USER, process.env.APP_PASSWORD)) return NextResponse.next();
  return new NextResponse("Authentication required", { status: 401, headers: { "WWW-Authenticate": 'Basic realm="Council of AI"' } });
}

export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"] };
