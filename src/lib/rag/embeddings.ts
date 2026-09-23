import { OpenAIEmbeddings } from "@langchain/openai";

export const EMBEDDING_DIM = 1536; // text-embedding-3-small

let embedder: OpenAIEmbeddings | null = null;
function getEmbedder(): OpenAIEmbeddings {
  if (!embedder) {
    embedder = new OpenAIEmbeddings({
      apiKey: process.env.OPENAI_API_KEY,
      model: "text-embedding-3-small",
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
