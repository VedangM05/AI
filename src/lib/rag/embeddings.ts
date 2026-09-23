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

export function embedTexts(texts: string[]): Promise<number[][]> {
  return getEmbedder().embedDocuments(texts);
}

export function embedText(text: string): Promise<number[]> {
  return getEmbedder().embedQuery(text);
}
