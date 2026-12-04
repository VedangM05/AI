import { NextRequest, NextResponse } from "next/server";
import { HumanMessage, AIMessage, BaseMessage } from "@langchain/core/messages";
import { SqliteSaver } from "@langchain/langgraph-checkpoint-sqlite";
import { createRagGraph, RagState } from "@/lib/rag-graph";
import {
  ensureSession,
  resolveThread,
  getThreadMessages,
  appendMessage,
  listThreads,
  startRun,
  finishRun,
  getRun,
  checkpointPath,
  countUserMessagesSince,
  pruneOldData,
  RunEvent,
} from "@/lib/db";
import { rateLimit, clientKey, retryAfterSeconds, MAX_MESSAGE_CHARS } from "@/lib/guard";

export const dynamic = "force-dynamic";

// Checkpoints are keyed by run id (not thread id): chat history already lives in
// the messages table, so a per-run checkpoint chain gives crash-resume and
// replay without the graph's message channel double-counting history.
const ragGraph = createRagGraph(undefined, SqliteSaver.fromConnString(checkpointPath()));
setImmediate(pruneOldData); // retention: see db.ts

function eventDetail(node: string, patch: Partial<RagState>): Record<string, unknown> {
  if (node === "retrieve") return { query: patch.query, sources: patch.sources?.length ?? 0 };
  if (node === "route") return { mode: patch.mode };
  if (node === "generate") return { attempt: patch.generationCount, chars: patch.draftAnswer?.length ?? 0 };
  if (node === "verify") {
    const v = patch.verification;
    return { groundedness: v?.groundednessScore, unsupportedClaims: v?.claims.filter((c) => c.status !== "supported").length, falseRefusal: v?.falseRefusal ?? false };
  }
  return {};
}

// Runs (or, with input=null, resumes from the last checkpoint) one graph run,
// recording a per-node event trail. Finishes the run row as ok/error either way.
async function executeRun(runId: string, input: { messages: BaseMessage[]; strict: boolean } | null, priorEvents: RunEvent[] = []) {
  const config = { configurable: { thread_id: runId }, streamMode: "updates" as const };
  const events = [...priorEvents];
  let last = Date.now();
  try {
    for await (const chunk of await ragGraph.stream(input, config)) {
      for (const [node, patch] of Object.entries(chunk as Record<string, Partial<RagState>>)) {
        events.push({ node, ms: Date.now() - last, detail: eventDetail(node, patch) });
        last = Date.now();
      }
    }
    const state = (await ragGraph.getState(config)).values as RagState;
    if (!state.messages?.length) throw new Error("Nothing to resume: no checkpoint found for this run.");
    finishRun(runId, "ok", events);
    return { state, events };
  } catch (err) {
    finishRun(runId, "error", events, err instanceof Error ? err.message : String(err));
    throw err;
  }
}
const SESSION_COOKIE = "council_session";
const ONE_YEAR_SECONDS = 60 * 60 * 24 * 365;

function getSessionId(req: NextRequest): string {
  return ensureSession(req.cookies.get(SESSION_COOKIE)?.value);
}

function withSessionCookie(res: NextResponse, sessionId: string): NextResponse {
  res.cookies.set(SESSION_COOKIE, sessionId, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: ONE_YEAR_SECONDS,
    path: "/",
  });
  return res;
}

// Loads a thread's persisted history so the client can restore a conversation
// (e.g. after a page reload) without ever having stored it itself.
export async function GET(req: NextRequest) {
  const sessionId = getSessionId(req);
  const threadId = req.nextUrl.searchParams.get("threadId");
  // No threadId: list this session's threads for the history sidebar.
  if (!threadId) {
    return withSessionCookie(NextResponse.json({ threads: listThreads(sessionId) }), sessionId);
  }
  // Returns [] for a thread that doesn't belong to this session, rather than
  // erroring -- same effect (nothing restored), no information leaked about
  // whether that threadId exists at all.
  const messages = getThreadMessages(threadId, sessionId);
  return withSessionCookie(NextResponse.json({ messages }), sessionId);
}

const DAILY_CHAT_LIMIT = Number(process.env.DAILY_CHAT_LIMIT ?? 200);

function tooMany(error: string, retryAfterSec: number) {
  return NextResponse.json({ error }, { status: 429, headers: { "Retry-After": String(retryAfterSec) } });
}

export async function POST(req: NextRequest) {
  let runId: string | undefined;
  try {
    const rl = rateLimit(`chat:${clientKey(req)}`, Number(process.env.CHAT_PER_MINUTE ?? 20), 60_000);
    if (!rl.ok) return tooMany("Too many requests. Slow down and retry shortly.", rl.retryAfterSec);
    const body = await req.json();
    const { message, threadId: requestedThreadId, resumeRunId, strict } = body as {
      message?: unknown;
      threadId?: unknown;
      resumeRunId?: unknown;
      strict?: unknown;
    };
    if ((resumeRunId !== undefined && typeof resumeRunId !== "string") || (requestedThreadId !== undefined && typeof requestedThreadId !== "string")) {
      return NextResponse.json({ error: "threadId and resumeRunId must be strings." }, { status: 400 });
    }

    if (!process.env.GROQ_API_KEY) {
      return NextResponse.json(
        { error: "Missing GROQ_API_KEY. Add it to .env.local and restart dev server." },
        { status: 500 }
      );
    }

    const sessionId = getSessionId(req);
    let threadId: string;
    let result: { state: RagState; events: RunEvent[] };

    if (resumeRunId) {
      // Resume a crashed/failed run from its last checkpoint; its user message
      // was already stored when the run started.
      const run = getRun(resumeRunId, sessionId);
      if (!run || run.status === "ok") {
        return NextResponse.json({ error: "No resumable run with that id." }, { status: 404 });
      }
      runId = run.id;
      threadId = run.threadId;
      result = await executeRun(runId, null, run.events);
    } else {
      if (!message || typeof message !== "string" || !message.trim()) {
        return NextResponse.json(
          { error: "Request body must include a non-empty 'message' string." },
          { status: 400 }
        );
      }
      if (message.length > MAX_MESSAGE_CHARS) {
        return NextResponse.json({ error: `Message too long (max ${MAX_MESSAGE_CHARS} characters).` }, { status: 413 });
      }
      if (countUserMessagesSince(sessionId, Date.now() - 86_400_000) >= DAILY_CHAT_LIMIT) {
        return tooMany("Daily message limit reached for this session.", 3600);
      }
      // Silently issues a fresh thread if requestedThreadId is missing or isn't
      // owned by this session, rather than erroring -- see resolveThread().
      threadId = resolveThread(requestedThreadId, sessionId);

      const history = getThreadMessages(threadId, sessionId);
      const langChainMessages: BaseMessage[] = [
        ...history.map((m) =>
          m.role === "user" ? new HumanMessage(m.content) : new AIMessage(m.content)
        ),
        new HumanMessage(message),
      ].slice(-10);

      // Stored before the run so a crash leaves the question on record.
      appendMessage(threadId, { role: "user", content: message });
      runId = startRun(threadId);
      // Strict mode (per request, or forced with STRICT_ONLY=1) answers only from the documents.
      result = await executeRun(runId, { messages: langChainMessages, strict: process.env.STRICT_ONLY === "1" || strict === true });
    }

    const aiMessages = result.state.messages.filter((m: BaseMessage) => m instanceof AIMessage);
    const reply = (aiMessages[aiMessages.length - 1]?.content as string) || "";

    const sources = result.state.sources.map((s) => ({
      source: s.payload.source,
      type: s.payload.type,
      text: s.payload.text,
      score: s.score,
    }));
    const verification = result.state.verification && {
      groundednessScore: result.state.verification.groundednessScore,
      claims: result.state.verification.claims,
      regenerationCount: Math.max(0, result.state.generationCount - 1),
    };
    const trace = { runId, status: "ok" as const, events: result.events };

    appendMessage(threadId, { role: "assistant", content: reply, sources, verification, runId });

    return withSessionCookie(
      NextResponse.json({ reply, threadId, sources, verification, trace, mode: result.state.mode }),
      sessionId
    );
  } catch (err) {
    console.error("/api/chat error", err);
    const message = err instanceof Error ? err.message : "Unknown error";

    // Match "401" as a status code, not as a substring of e.g. "Used 199401" in a rate-limit message.
    if (/^429\b|rate limit/i.test(message)) {
      return NextResponse.json(
        { error: "The model provider's rate limit was reached. Wait a few minutes and retry.", details: message, runId },
        { status: 429, headers: { "Retry-After": String(retryAfterSeconds(message) ?? 60) } }
      );
    }

    if (message.includes("API key") || /^401\b/.test(message) || message.includes("Unauthorized")) {
      return NextResponse.json(
        {
          error: "API key error. Please check your GROQ_API_KEY / GOOGLE_API_KEY environment variables.",
          details: message,
          runId,
        },
        { status: 401 }
      );
    }

    if (message.includes("ECONNREFUSED") || message.includes("fetch failed")) {
      return NextResponse.json(
        {
          error: "Connection error. Please check your API configuration and network connection.",
          details: message,
          runId,
        },
        { status: 503 }
      );
    }

    return NextResponse.json(
      { error: message, runId },
      { status: 500 }
    );
  }
}
