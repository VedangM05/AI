import { StateGraph, END, START } from "@langchain/langgraph";
import { BaseMessage, AIMessage, HumanMessage } from "@langchain/core/messages";
import { retrieve } from "./rag/retrieve";
import { generateAnswer } from "./rag/generate";
import { ScoredChunk } from "./rag/vectorstore";
import { ProviderConfig } from "./llm";

interface RagState {
  messages: BaseMessage[];
  sources: ScoredChunk[];
}

function lastUserQuery(messages: BaseMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i] instanceof HumanMessage) {
      return messages[i].content as string;
    }
  }
  return "";
}

// Retrieve top-k evidence for the latest user message, then generate a grounded
// answer from it. Kept as two nodes (rather than one) so Phase 3 can slot a
// verification node in after "generate" without restructuring this graph.
export function createRagGraph(providerConfig?: ProviderConfig) {
  async function retrieveNode(state: RagState): Promise<Partial<RagState>> {
    const query = lastUserQuery(state.messages);
    const sources = query ? await retrieve(query, 5) : [];
    return { sources };
  }

  async function generateNode(state: RagState): Promise<Partial<RagState>> {
    const answer = await generateAnswer(state.messages, state.sources, providerConfig);
    return { messages: [new AIMessage(answer)] };
  }

  const workflow = new StateGraph<RagState>({
    channels: {
      messages: {
        reducer: (x: BaseMessage[], y: BaseMessage[]) => x.concat(y),
        default: () => [],
      },
      sources: {
        reducer: (_x: ScoredChunk[], y: ScoredChunk[]) => y,
        default: () => [],
      },
    },
  })
    .addNode("retrieve", retrieveNode)
    .addNode("generate", generateNode)
    .addEdge(START, "retrieve")
    .addEdge("retrieve", "generate")
    .addEdge("generate", END);

  return workflow.compile();
}
