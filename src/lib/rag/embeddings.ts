import { GoogleGenerativeAIEmbeddings } from "@langchain/google-genai";

export type EmbeddingProvider = "gemini" | "cohere";

export const EMBEDDING_DIMS: Record<EmbeddingProvider, number> = {
  gemini: 3072, // gemini-embedding-001
  cohere: 1024, // embed-english-v3.0
};

let embedder: GoogleGenerativeAIEmbeddings | null = null;
function getEmbedder(): GoogleGenerativeAIEmbeddings {
  if (!embedder) {
    embedder = new GoogleGenerativeAIEmbeddings({
      apiKey: process.env.GOOGLE_API_KEY,
      model: "gemini-embedding-001",
    });
  }
  return embedder;
}

// @langchain/google-genai silently turns a failed embedding batch (e.g. a 429)
// into empty vectors instead of throwing, which then surfaces three layers
// downstream as a cryptic Qdrant "Unprocessable Entity". Fail loudly here instead.
function assertValidVector(vector: number[], dim: number, context: string): void {
  if (vector.length !== dim) {
    throw new Error(
      `Embedding failed for ${context}: got ${vector.length} dimensions, expected ${dim}. ` +
        `This usually means the embedding API call failed (e.g. rate limit) but didn't throw.`
    );
  }
}

// Gemini's free-tier embedding RPM is low enough that back-to-back calls (e.g.
// ingesting a document, then immediately asking a question) can trip it. Space
// our own calls out so we don't trip a limit we could avoid by just being slower.
const MIN_CALL_INTERVAL_MS = 4000;
let lastGeminiCallAt = 0;
async function throttleGemini(): Promise<void> {
  const wait = lastGeminiCallAt + MIN_CALL_INTERVAL_MS - Date.now();
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  lastGeminiCallAt = Date.now();
}

async function embedWithGeminiDocuments(texts: string[]): Promise<number[][]> {
  await throttleGemini();
  const vectors = await getEmbedder().embedDocuments(texts);
  vectors.forEach((v, i) => assertValidVector(v, EMBEDDING_DIMS.gemini, `text ${i + 1}/${texts.length}`));
  return vectors;
}

async function embedWithGeminiQuery(text: string): Promise<number[]> {
  await throttleGemini();
  const vector = await getEmbedder().embedQuery(text);
  assertValidVector(vector, EMBEDDING_DIMS.gemini, "query");
  return vector;
}

// Cohere fallback, called via plain fetch (no SDK) — @langchain/cohere requires a
// @langchain/core peer version that conflicts with @langchain/google-genai's exact
// pin, and this is a rarely-used fallback path that doesn't need a full wrapper.
const COHERE_MAX_BATCH = 96; // Cohere rejects more than 96 texts per request.
async function cohereEmbed(texts: string[], inputType: "search_document" | "search_query"): Promise<number[][]> {
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += COHERE_MAX_BATCH) {
    out.push(...(await cohereEmbedBatch(texts.slice(i, i + COHERE_MAX_BATCH), inputType)));
  }
  return out;
}

async function cohereEmbedBatch(texts: string[], inputType: "search_document" | "search_query"): Promise<number[][]> {
  const apiKey = process.env.COHERE_API_KEY;
  if (!apiKey) {
    throw new Error("Gemini embedding failed and COHERE_API_KEY is not set, so there's no fallback.");
  }
  const res = await fetch("https://api.cohere.com/v1/embed", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ texts, model: "embed-english-v3.0", input_type: inputType }),
  });
  if (!res.ok) {
    throw new Error(`Cohere embed request failed: ${res.status} ${await res.text()}`);
  }
  const data = (await res.json()) as { embeddings?: number[][] };
  const vectors = data.embeddings ?? [];
  if (vectors.length !== texts.length) {
    throw new Error(`Cohere embed returned ${vectors.length} vectors for ${texts.length} texts.`);
  }
  vectors.forEach((v, i) => assertValidVector(v, EMBEDDING_DIMS.cohere, `text ${i + 1}/${texts.length}`));
  return vectors;
}

export interface EmbedResult {
  vectors: number[][];
  provider: EmbeddingProvider;
}

// Ingestion-side: embed a batch of document chunks, falling back to Cohere (a
// separate vector space/collection — see vectorstore.ts) if Gemini fails.
export async function embedDocuments(texts: string[]): Promise<EmbedResult> {
  try {
    return { vectors: await embedWithGeminiDocuments(texts), provider: "gemini" };
  } catch (err) {
    console.error("Gemini embedding failed, falling back to Cohere:", err);
    return { vectors: await cohereEmbed(texts, "search_document"), provider: "cohere" };
  }
}

export async function embedQueryCohere(text: string): Promise<number[]> {
  return (await cohereEmbed([text], "search_query"))[0];
}

// Query-side: embed a single question, falling back to Cohere if Gemini fails.
export async function embedQuery(text: string): Promise<{ vector: number[]; provider: EmbeddingProvider }> {
  try {
    return { vector: await embedWithGeminiQuery(text), provider: "gemini" };
  } catch (err) {
    console.error("Gemini embedding failed, falling back to Cohere:", err);
    const [vector] = await cohereEmbed([text], "search_query");
    return { vector, provider: "cohere" };
  }
}
