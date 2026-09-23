import { NextResponse } from "next/server";
import { HumanMessage, AIMessage, BaseMessage, SystemMessage } from "@langchain/core/messages";
import { createRagGraph, RagState } from "@/lib/rag-graph";

export const dynamic = "force-dynamic";

const ragGraph = createRagGraph();

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const { messages, threadId } = body as {
      messages: { role: "user" | "assistant" | "system"; content: string }[];
      threadId?: string;
    };

    if (!process.env.GROQ_API_KEY) {
      return NextResponse.json(
        { error: "Missing GROQ_API_KEY. Add it to .env.local and restart dev server." },
        { status: 500 }
      );
    }

    if (!messages || !Array.isArray(messages) || messages.length === 0) {
      return NextResponse.json(
        { error: "Request body must include non-empty messages array." },
        { status: 400 }
      );
    }

    const currentThreadId = threadId || `thread-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

    const recentMessages = messages.slice(-10);

    const langChainMessages: BaseMessage[] = recentMessages.map((m) => {
      if (m.role === "user") return new HumanMessage(m.content);
      if (m.role === "assistant") return new AIMessage(m.content);
      return new SystemMessage(m.content);
    });

    const result = (await ragGraph.invoke({ messages: langChainMessages })) as unknown as RagState;

    const aiMessages = result.messages.filter((m: BaseMessage) => m instanceof AIMessage);
    const reply = (aiMessages[aiMessages.length - 1]?.content as string) || "";

    return NextResponse.json({
      reply,
      threadId: currentThreadId,
      sources: result.sources.map((s) => ({
        source: s.payload.source,
        type: s.payload.type,
        text: s.payload.text,
        score: s.score,
      })),
      verification: result.verification && {
        groundednessScore: result.verification.groundednessScore,
        claims: result.verification.claims,
        regenerationCount: Math.max(0, result.generationCount - 1),
      },
    });
  } catch (err) {
    console.error("/api/chat error", err);
    const message = err instanceof Error ? err.message : "Unknown error";

    if (message.includes("API key") || message.includes("401") || message.includes("Unauthorized")) {
      return NextResponse.json(
        {
          error: "API key error. Please check your GROQ_API_KEY / GOOGLE_API_KEY environment variables.",
          details: message,
        },
        { status: 401 }
      );
    }

    if (message.includes("ECONNREFUSED") || message.includes("fetch failed")) {
      return NextResponse.json(
        {
          error: "Connection error. Please check your API configuration and network connection.",
          details: message,
        },
        { status: 503 }
      );
    }

    return NextResponse.json(
      { error: message },
      { status: 500 }
    );
  }
}
