import { embedQuery, embedQueryCohere } from "./embeddings";
import { queryTopK, ScoredChunk } from "./vectorstore";

export async function retrieve(query: string, k = 5): Promise<ScoredChunk[]> {
  const { vector, provider } = await embedQuery(query);
  const hits = await queryTopK(provider, vector, k);
  // Documents ingested while Gemini was failing live only in the Cohere collection,
  // so a Gemini-only search would never find them. Search it too and merge.
  // ponytail: cross-model cosine scores aren't strictly comparable; add a reranker if that matters.
  if (provider === "gemini" && process.env.COHERE_API_KEY) {
    try {
      hits.push(...(await queryTopK("cohere", await embedQueryCohere(query), k)));
    } catch (err) {
      console.error("Cohere query-side search failed, using Gemini results only:", err);
    }
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, k);
}
