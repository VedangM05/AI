import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import { createLLM, ProviderConfig } from "../llm";
import { ScoredChunk } from "./vectorstore";

const GROQ_JUDGE: ProviderConfig = { type: "groq", model: "openai/gpt-oss-120b", temperature: 0 };

// The judge runs on a different model family than the generator (Groq), so the two
// don't share blind spots. Falls back to Groq when there's no Google key or Gemini fails.
export const JUDGE_PROVIDER: ProviderConfig = process.env.GOOGLE_API_KEY
  ? { type: "gemini", model: process.env.JUDGE_MODEL || "gemini-3.5-flash-lite", temperature: 0 }
  : GROQ_JUDGE;

// Gemini's free tier allows 15 requests/minute per model. Space judge calls out so
// bursts don't 429 (and silently fall back to the generator's model family). Paid
// keys can set JUDGE_MIN_INTERVAL_MS=0.
let nextSlot = 0;
async function paced(config: ProviderConfig): Promise<void> {
  if (config.type !== "gemini") return;
  const interval = Number(process.env.JUDGE_MIN_INTERVAL_MS ?? 4200);
  const at = Math.max(Date.now(), nextSlot);
  nextSlot = at + interval;
  if (at > Date.now()) await new Promise((r) => setTimeout(r, at - Date.now()));
}

// Gemini 3 models may return content as an array of blocks instead of a string.
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((b) => (typeof b === "string" ? b : (b as { text?: string })?.text ?? "")).join("");
  }
  return String(content ?? "");
}

type ClaimStatus = "supported" | "unsupported" | "partially_supported";

export interface ClaimVerdict {
  claim: string;
  status: ClaimStatus;
}

export interface VerificationResult {
  claims: ClaimVerdict[];
  groundednessScore: number; // supported / total; 1 when there are no claims to check
  hasUnsupported: boolean;
  falseRefusal?: boolean; // the answer said "I don't know" but the evidence does answer the question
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
  await paced(providerConfig);
  const response = await llm.invoke([system, new HumanMessage(answer)]);
  try {
    const parsed = parseJsonArray(textOf(response.content));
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

  // Include the source name, as the generator sees it: answers often attribute
  // claims ("According to x.pdf, ..."), which are unverifiable without it.
  const evidence = chunks.map((c, i) => `[${i + 1}] (source: ${c.payload.source})\n${c.payload.text}`).join("\n\n");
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
  // Gemini rejects a request with no user turn, so the instructions go in a human message too.
  await paced(providerConfig);
  const response = await llm.invoke([system, new HumanMessage("Judge each claim now.")]);
  try {
    const parsed = parseJsonArray(textOf(response.content)) as Array<{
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

// A refusal makes no claims, so claim checking passes it vacuously. Ask the judge whether the
// evidence really lacks the answer; on any doubt or parse failure, trust the refusal.
async function evidenceAnswers(question: string, chunks: ScoredChunk[], providerConfig: ProviderConfig): Promise<boolean> {
  if (chunks.length === 0) return false;
  const evidence = chunks.map((c, i) => `[${i + 1}] (source: ${c.payload.source})\n${c.payload.text}`).join("\n\n");
  const system = new SystemMessage(
    `Does the evidence below contain the information needed to answer the question? Answer true only if the answer is stated in the evidence; related but non-answering text is false. Respond with ONLY JSON: {"answerable": true} or {"answerable": false}.\n\nEvidence:\n${evidence}`
  );
  await paced(providerConfig);
  const response = await createLLM(providerConfig).invoke([system, new HumanMessage(`Question: ${question}`)]);
  try {
    const raw = textOf(response.content);
    return JSON.parse(raw.match(/\{[\s\S]*\}/)?.[0] ?? "").answerable === true;
  } catch {
    return false;
  }
}

// After the Gemini judge fails (e.g. its free daily quota is spent) skip it for a while
// instead of paying a pacing delay plus a failed request on every verification.
let geminiDownUntil = 0;
function cooldownMs(err: unknown): number {
  const m = String(err instanceof Error ? err.message : err).match(/retry(?:Delay)?\D{0,6}?([\d.]+)\s*s/i);
  return Math.min(m ? Number(m[1]) * 1000 : 60_000, 6 * 3_600_000);
}

export async function verifyAnswer(
  answer: string,
  chunks: ScoredChunk[],
  providerConfig: ProviderConfig = JUDGE_PROVIDER,
  question?: string // when given, a claim-free answer (a refusal) is checked against the evidence
): Promise<VerificationResult> {
  if (providerConfig.type === "groq" || Date.now() < geminiDownUntil) {
    return runVerification(answer, chunks, GROQ_JUDGE, question);
  }
  try {
    return await runVerification(answer, chunks, providerConfig, question);
  } catch (err) {
    geminiDownUntil = Date.now() + cooldownMs(err);
    console.warn(`Judge model failed, using Groq for ${Math.round((geminiDownUntil - Date.now()) / 1000)}s:`, err instanceof Error ? err.message.slice(0, 160) : err);
    return runVerification(answer, chunks, GROQ_JUDGE, question);
  }
}

export async function runVerification(
  answer: string,
  chunks: ScoredChunk[],
  providerConfig: ProviderConfig,
  question?: string
): Promise<VerificationResult> {
  const claims = await decomposeClaims(answer, providerConfig);
  const verdicts = await judgeClaims(claims, chunks, providerConfig);
  const falseRefusal = claims.length === 0 && !!question && (await evidenceAnswers(question, chunks, providerConfig));
  const supportedCount = verdicts.filter((v) => v.status === "supported").length;
  return {
    claims: verdicts,
    groundednessScore: verdicts.length === 0 ? 1 : supportedCount / verdicts.length,
    hasUnsupported: verdicts.some((v) => v.status !== "supported"),
    ...(falseRefusal && { falseRefusal }),
  };
}
