import { embedText } from "./embeddings";
import { queryTopK, ScoredChunk } from "./vectorstore";

export async function retrieve(query: string, k = 5): Promise<ScoredChunk[]> {
  const vector = await embedText(query);
  return queryTopK(vector, k);
}
