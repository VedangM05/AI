import { embedQuery } from "./embeddings";
import { queryTopK, ScoredChunk } from "./vectorstore";

export async function retrieve(query: string, k = 5): Promise<ScoredChunk[]> {
  const { vector, provider } = await embedQuery(query);
  return queryTopK(provider, vector, k);
}
