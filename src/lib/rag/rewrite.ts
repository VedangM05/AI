import { BaseMessage, HumanMessage, SystemMessage } from "@langchain/core/messages";
import { createLLM, ProviderConfig } from "../llm";

const DEFAULT_PROVIDER: ProviderConfig = { type: "groq", model: "openai/gpt-oss-120b", temperature: 0 };

// Follow-ups like "how many?" retrieve nothing useful on their own. Rewrite the
// last user message into a standalone search query using the prior turns.
// First turns skip the LLM call entirely; any failure falls back to the raw text.
export async function rewriteQuery(
  messages: BaseMessage[],
  providerConfig: ProviderConfig = DEFAULT_PROVIDER
): Promise<string> {
  const last = messages[messages.length - 1]?.content as string;
  if (messages.length < 2) return last ?? "";
  try {
    const transcript = messages
      .slice(0, -1)
      .map((m) => `${m instanceof HumanMessage ? "User" : "Assistant"}: ${String(m.content).slice(0, 500)}`)
      .join("\n");
    const response = await createLLM(providerConfig).invoke([
      new SystemMessage(
        "Rewrite the user's last message as a single standalone search query, resolving pronouns and references using the conversation. " +
          "If it is already standalone, return it unchanged. Respond with ONLY the query text."
      ),
      new HumanMessage(`${transcript}\n\nLast message: ${last}`),
    ]);
    return String(response.content).trim() || last;
  } catch {
    return last;
  }
}
