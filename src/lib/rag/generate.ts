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
  providerConfig: ProviderConfig = DEFAULT_PROVIDER,
  unsupportedClaims: string[] = [],
  refusedDespiteEvidence = false
): Promise<string> {
  const llm = createLLM(providerConfig);
  let systemPrompt = buildGroundedSystemPrompt(chunks);
  if (unsupportedClaims.length > 0) {
    systemPrompt +=
      `\n\nYour previous answer included claims not supported by the evidence above:\n` +
      unsupportedClaims.map((c) => `- ${c}`).join("\n") +
      `\n\nRegenerate your answer using ONLY claims directly supported by the evidence. If you can't answer without those claims, say you don't know instead.`;
  }
  if (refusedDespiteEvidence) {
    systemPrompt +=
      "\n\nYour previous answer said you don't know, but a check found the evidence above does answer the question. Re-read it and answer using only what it states, citing sources.";
  }
  const systemMessage = new SystemMessage(systemPrompt);
  const response = await llm.invoke([systemMessage, ...messages]);
  return response.content as string;
}

// Used only when the router decides a question isn't about the user's documents.
// The reply is labeled "general knowledge, not verified" in the UI.
export async function generateGeneralAnswer(
  messages: BaseMessage[],
  providerConfig: ProviderConfig = DEFAULT_PROVIDER
): Promise<string> {
  const system = new SystemMessage(
    "You are a helpful, concise assistant. Answer from your general knowledge. If you are not sure, say so rather than guessing. " +
      "Do not claim to have read any documents; this answer does not come from the user's knowledge base."
  );
  const response = await createLLM(providerConfig).invoke([system, ...messages]);
  return response.content as string;
}
