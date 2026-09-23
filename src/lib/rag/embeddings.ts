import { GoogleGenerativeAIEmbeddings } from "@langchain/google-genai";

export const EMBEDDING_DIM = 3072; // gemini-embedding-001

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
function assertValidVector(vector: number[], context: string): void {
  if (vector.length !== EMBEDDING_DIM) {
    throw new Error(
      `Embedding failed for ${context}: got ${vector.length} dimensions, expected ${EMBEDDING_DIM}. ` +
        `This usually means the Gemini API call failed (e.g. rate limit) but didn't throw.`
    );
  }
}

export async function embedTexts(texts: string[]): Promise<number[][]> {
  const vectors = await getEmbedder().embedDocuments(texts);
  vectors.forEach((v, i) => assertValidVector(v, `text ${i + 1}/${texts.length}`));
  return vectors;
}

export async function embedText(text: string): Promise<number[]> {
  const vector = await getEmbedder().embedQuery(text);
  assertValidVector(vector, "query");
  return vector;
}
