import { ChatGroq } from "@langchain/groq";
import { ChatOpenAI } from "@langchain/openai";
import { ChatGoogleGenerativeAI } from "@langchain/google-genai";
import { ChatOllama } from "@langchain/ollama";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";

type ProviderType = "groq" | "openai" | "gemini" | "ollama";

export interface ProviderConfig {
  type: ProviderType;
  model?: string;
  apiKey?: string;
  baseUrl?: string;
  temperature?: number;
}

// Multi-provider LLM factory, shared by every graph in this project.
export function createLLM(config: ProviderConfig): BaseChatModel {
  const temperature = config.temperature ?? 0.7;

  switch (config.type) {
    case "groq":
      return new ChatGroq({
        apiKey: config.apiKey || process.env.GROQ_API_KEY,
        // GROQ_MODEL overrides every call, e.g. to run evals on a model with spare quota.
        model: process.env.GROQ_MODEL || config.model || "openai/gpt-oss-120b",
        temperature,
        maxRetries: 3, // exponential backoff on transient 429/5xx; daily-quota errors still surface
      });

    case "openai":
      return new ChatOpenAI({
        apiKey: config.apiKey || process.env.OPENAI_API_KEY,
        model: config.model || "gpt-4o-mini",
        temperature,
      });

    case "gemini":
      return new ChatGoogleGenerativeAI({
        apiKey: config.apiKey || process.env.GOOGLE_API_KEY,
        model: config.model || "gemini-3.6-flash",
        temperature,
        maxRetries: 1, // fail fast on 429/503 so callers can fall back, not stall for minutes
      });

    case "ollama":
      return new ChatOllama({
        baseUrl: config.baseUrl || "http://localhost:11434",
        model: config.model || "llama3.2",
        temperature,
      });

    default:
      throw new Error(`Unsupported provider type: ${config.type}`);
  }
}
