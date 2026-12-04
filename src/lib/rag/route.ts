import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import { createLLM, ProviderConfig } from "../llm";
import { ScoredChunk } from "./vectorstore";

const DEFAULT_PROVIDER: ProviderConfig = { type: "groq", model: "openai/gpt-oss-120b", temperature: 0 };

export type Mode = "kb" | "general";

const QUESTION_WORDS = new Set(["Who", "What", "Which", "When", "Where", "Why", "How", "Is", "Are", "Does", "Did", "Do", "Can", "Could", "Tell", "Give", "Show", "Explain"]);
const CONNECTORS = new Set(["of", "the", "and", "de"]);

// Deterministic check: does the question name something that appears in the passages?
// Two adjacent capitalized words ("Haldyne Robotics", "Council of AI") or a hyphenated
// identifier ("Ferrite-A") that both occur in the passage text means the question is
// about the documents. Single capitalized words ("Python", "France") don't count, so
// general questions that share a common word with a document still go to the LLM router.
export function namesPassageEntity(query: string, passageTexts: string[]): boolean {
  const haystack = passageTexts.join(" ").toLowerCase();
  const has = (w: string) => haystack.includes(w.toLowerCase());
  const tokens = query.split(/[^A-Za-z0-9'-]+/).filter(Boolean);
  const cap = (i: number) => /^[A-Z]/.test(tokens[i] ?? "") && !(i === 0 && QUESTION_WORDS.has(tokens[i]));
  for (let i = 0; i < tokens.length; i++) {
    if (/^[A-Za-z]+-[A-Za-z0-9]+$/.test(tokens[i]) && has(tokens[i])) return true;
    if (!cap(i)) continue;
    // next capitalized word, optionally across a connector ("Council of AI")
    const j = CONNECTORS.has(tokens[i + 1]) ? i + 2 : i + 1;
    if (cap(j) && has(tokens[i]) && has(tokens[j])) return true;
  }
  return false;
}

// Deterministic check: an explicit pointer at the user's own materials ("this document",
// "my resume", "the uploaded file") means kb. Narrow on purpose: "a file" or "the file command" don't match.
export function refersToUserMaterials(query: string): boolean {
  return /\b(this|these|my|the (?:uploaded|attached))\s+(?:\w+\s+)?(documents?|docs?|files?|pdfs?|resume|cv|knowledge base)\b/i.test(query);
}

// Decide whether a question is about the user's documents ("kb": answer only from
// evidence, claim-verified) or is general knowledge / conversation ("general": answer
// from the model, clearly labeled unverified). The retrieved passages are the signal:
// a question that names something in them is a documents question even if the
// document doesn't answer it, so it still gets the strict "I don't know" treatment.
// Any failure falls back to "kb", the safe side.
export async function routeQuestion(
  query: string,
  sources: ScoredChunk[],
  providerConfig: ProviderConfig = DEFAULT_PROVIDER
): Promise<Mode> {
  try {
    return await classifyQuestion(query, sources, providerConfig);
  } catch (err) {
    console.warn("Router failed, using the strict documents path:", err instanceof Error ? err.message.slice(0, 200) : err);
    return "kb";
  }
}

// Same decision, but errors propagate (used by the router eval so a provider failure
// isn't mistaken for a routing answer).
export async function classifyQuestion(
  query: string,
  sources: ScoredChunk[],
  providerConfig: ProviderConfig = DEFAULT_PROVIDER
): Promise<Mode> {
  if (sources.length === 0) return "general";
  if (refersToUserMaterials(query) || namesPassageEntity(query, sources.map((c) => c.payload.text))) return "kb";
  const passages = sources
    .slice(0, 4)
    .map((c) => `(${c.payload.source}) ${c.payload.text.slice(0, 1200)}`)
    .join("\n");
  const response = await createLLM(providerConfig).invoke([
    new SystemMessage(
      "Decide whether the user's question is about their own documents. Answer with exactly one word.\n" +
        "- kb: ONLY if the question refers to something specific in the passages below: a name, product, project, company, number or term that appears there, or the user's own materials (\"my resume\", \"this document\", \"the file\"). Asking about a missing detail of something named in the passages is still kb.\n" +
        "- general: everything else: world knowledge, science, geography, sports, history, math, coding or writing help, casual chat. A question is general even when the passages are unrelated or merely share a common word with it.\n" +
        "When unsure whether the question refers to the passages, answer general.\n\n" +
        `Passages:\n${passages}`
    ),
    new HumanMessage(`Question: ${query}\nAnswer (kb or general):`),
  ]);
  return /general/i.test(String(response.content)) ? "general" : "kb";
}
