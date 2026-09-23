import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import { createLLM, ProviderConfig } from "../llm";
import { ScoredChunk } from "./vectorstore";

const DEFAULT_PROVIDER: ProviderConfig = {
  type: "groq",
  model: "openai/gpt-oss-120b",
  temperature: 0,
};

type ClaimStatus = "supported" | "unsupported" | "partially_supported";

export interface ClaimVerdict {
  claim: string;
  status: ClaimStatus;
}

export interface VerificationResult {
  claims: ClaimVerdict[];
  groundednessScore: number; // supported / total; 1 when there are no claims to check
  hasUnsupported: boolean;
}

const STATUSES: ClaimStatus[] = ["supported", "unsupported", "partially_supported"];

function parseJsonArray(text: string): unknown[] {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
  const raw = fenced ? fenced[1] : text;
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error("Expected a JSON array");
  return parsed;
}

// FActScore-style: split the answer into atomic, independently checkable claims.
async function decomposeClaims(answer: string, providerConfig: ProviderConfig): Promise<string[]> {
  const llm = createLLM(providerConfig);
  const system = new SystemMessage(
    "Break the following answer into a JSON array of short, independent, atomic factual claims " +
      "(one fact per claim). If the answer makes no factual claims (e.g. it says it doesn't know, " +
      "or just asks a clarifying question), return an empty array. Respond with ONLY a JSON array " +
      "of strings — no markdown, no explanation."
  );
  const response = await llm.invoke([system, new HumanMessage(answer)]);
  try {
    const parsed = parseJsonArray(response.content as string);
    return parsed.filter((c): c is string => typeof c === "string");
  } catch {
    // Defensive fallback: treat the whole answer as one claim rather than
    // silently skipping verification because the model didn't return JSON.
    return [answer];
  }
}

// LLM-as-judge entailment check: does the retrieved evidence actually support
// each claim? One call for all claims (cheaper, and lets the judge compare them).
async function judgeClaims(
  claims: string[],
  chunks: ScoredChunk[],
  providerConfig: ProviderConfig
): Promise<ClaimVerdict[]> {
  if (claims.length === 0) return [];

  const evidence = chunks.map((c, i) => `[${i + 1}] ${c.payload.text}`).join("\n\n");
  const llm = createLLM(providerConfig);
  const system = new SystemMessage(
    `You are a strict fact-checker. For each numbered claim below, judge whether the evidence entails it. Respond with ONLY a JSON array, one object per claim, in the same order: [{"claim": "...", "status": "supported" | "unsupported" | "partially_supported"}].
- "supported": the evidence directly states this.
- "unsupported": the evidence does not say this, or contradicts it.
- "partially_supported": the evidence supports part of the claim but not all of it.

Evidence:
${evidence || "(none)"}

Claims:
${claims.map((c, i) => `${i + 1}. ${c}`).join("\n")}`
  );
  const response = await llm.invoke([system]);
  try {
    const parsed = parseJsonArray(response.content as string) as Array<{
      claim?: unknown;
      status?: unknown;
    }>;
    return claims.map((claim, i) => {
      const status = parsed[i]?.status;
      return {
        claim: typeof parsed[i]?.claim === "string" ? (parsed[i].claim as string) : claim,
        status: STATUSES.includes(status as ClaimStatus) ? (status as ClaimStatus) : "unsupported",
      };
    });
  } catch {
    // Defensive fallback: if the judge didn't return parseable JSON, don't
    // silently trust the claims — flag them so the caller can see something
    // went wrong instead of shipping an unverified answer as "grounded".
    return claims.map((claim) => ({ claim, status: "unsupported" as ClaimStatus }));
  }
}

export async function verifyAnswer(
  answer: string,
  chunks: ScoredChunk[],
  providerConfig: ProviderConfig = DEFAULT_PROVIDER
): Promise<VerificationResult> {
  const claims = await decomposeClaims(answer, providerConfig);
  const verdicts = await judgeClaims(claims, chunks, providerConfig);
  const supportedCount = verdicts.filter((v) => v.status === "supported").length;
  return {
    claims: verdicts,
    groundednessScore: verdicts.length === 0 ? 1 : supportedCount / verdicts.length,
    hasUnsupported: verdicts.some((v) => v.status !== "supported"),
  };
}
