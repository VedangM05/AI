import { StateGraph, END, START } from "@langchain/langgraph";
import { BaseMessage, AIMessage, HumanMessage } from "@langchain/core/messages";
import { retrieve } from "./rag/retrieve";
import { generateAnswer } from "./rag/generate";
import { verifyAnswer, VerificationResult } from "./rag/verify";
import { ScoredChunk } from "./rag/vectorstore";
import { ProviderConfig } from "./llm";

const MAX_REGENERATIONS = 2;

// LangGraph only applies a channel's `default` when a `reducer` is also given
// (an unreducered channel falls back to a plain last-value slot with no
// default), so these four "just replace" channels still need an explicit
// reducer -- shared here instead of repeating the same one-liner four times.
function replace<T>(_previous: T, next: T): T {
  return next;
}

export interface RagState {
  messages: BaseMessage[];
  sources: ScoredChunk[];
  draftAnswer: string;
  verification: VerificationResult | null;
  generationCount: number;
}

function lastUserQuery(messages: BaseMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i] instanceof HumanMessage) {
      return messages[i].content as string;
    }
  }
  return "";
}

// retrieve -> generate -> verify -> (unsupported claims left && retries remain
// ? back to generate : finalize). Caps at MAX_REGENERATIONS retries, then ships
// the best attempt with whatever's still unsupported visibly flagged, rather
// than looping forever chasing a perfectly grounded answer.
export function createRagGraph(providerConfig?: ProviderConfig) {
  async function retrieveNode(state: RagState): Promise<Partial<RagState>> {
    const query = lastUserQuery(state.messages);
    const sources = query ? await retrieve(query, 5) : [];
    return { sources };
  }

  async function generateNode(state: RagState): Promise<Partial<RagState>> {
    const unsupported = (state.verification?.claims ?? [])
      .filter((c) => c.status !== "supported")
      .map((c) => c.claim);
    const answer = await generateAnswer(state.messages, state.sources, providerConfig, unsupported);
    return { draftAnswer: answer, generationCount: state.generationCount + 1 };
  }

  async function verifyNode(state: RagState): Promise<Partial<RagState>> {
    const verification = await verifyAnswer(state.draftAnswer, state.sources, providerConfig);
    return { verification };
  }

  function routeAfterVerify(state: RagState): "generate" | "finalize" {
    const canRetry = state.generationCount <= MAX_REGENERATIONS;
    return state.verification?.hasUnsupported && canRetry ? "generate" : "finalize";
  }

  async function finalizeNode(state: RagState): Promise<Partial<RagState>> {
    return { messages: [new AIMessage(state.draftAnswer)] };
  }

  const workflow = new StateGraph<RagState>({
    channels: {
      messages: {
        reducer: (x: BaseMessage[], y: BaseMessage[]) => x.concat(y),
        default: () => [],
      },
      sources: {
        reducer: replace<ScoredChunk[]>,
        default: () => [],
      },
      draftAnswer: {
        reducer: replace<string>,
        default: () => "",
      },
      verification: {
        reducer: replace<VerificationResult | null>,
        default: () => null,
      },
      generationCount: {
        reducer: replace<number>,
        default: () => 0,
      },
    },
  })
    .addNode("retrieve", retrieveNode)
    .addNode("generate", generateNode)
    .addNode("verify", verifyNode)
    .addNode("finalize", finalizeNode)
    .addEdge(START, "retrieve")
    .addEdge("retrieve", "generate")
    .addEdge("generate", "verify")
    .addConditionalEdges("verify", routeAfterVerify, { generate: "generate", finalize: "finalize" })
    .addEdge("finalize", END);

  return workflow.compile();
}
