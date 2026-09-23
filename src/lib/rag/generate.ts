import { BaseMessage, SystemMessage } from "@langchain/core/messages";
import { createLLM, ProviderConfig } from "../llm";
import { ScoredChunk } from "./vectorstore";

const DEFAULT_PROVIDER: ProviderConfig = {
  type: "groq",
  model: "openai/gpt-oss-120b",
  temperature: 0.3,
};

function buildGroundedSystemPrompt(chunks: ScoredChunk[]): string {
  if (chunks.length === 0) {
    return "You are a helpful assistant for the Council of AI knowledge base. No relevant evidence was found for this question. Say plainly that you don't have information on this in the knowledge base — never guess or invent an answer.";
  }

  const evidence = chunks
    .map((c, i) => `[${i + 1}] (source: ${c.payload.source})\n${c.payload.text}`)
    .join("\n\n");

  return `You are a helpful assistant for the Council of AI knowledge base. Answer the question using ONLY the evidence below, citing sources inline as [1], [2], etc. matching the numbering. If the evidence does not actually answer the question, say you don't know instead of guessing or inventing an answer — do not use outside knowledge.

Evidence:
${evidence}`;
}

export async function generateAnswer(
  messages: BaseMessage[],
  chunks: ScoredChunk[],
  providerConfig: ProviderConfig = DEFAULT_PROVIDER
): Promise<string> {
  const llm = createLLM(providerConfig);
  const systemMessage = new SystemMessage(buildGroundedSystemPrompt(chunks));
  const response = await llm.invoke([systemMessage, ...messages]);
  return response.content as string;
}
