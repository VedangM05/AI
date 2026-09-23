import { QdrantClient } from "@qdrant/js-client-rest";
import { EMBEDDING_DIMS, EmbeddingProvider } from "./embeddings";

export interface ChunkPayload {
  source: string;
  chunkIndex: number;
  text: string;
  type: "text" | "image-caption";
}

export interface ScoredChunk {
  score: number;
  payload: ChunkPayload;
}

const BASE_COLLECTION_NAME = process.env.QDRANT_COLLECTION || "council_of_ai_corpus";

// Gemini and Cohere embeddings live in different vector spaces (different models,
// different dimensions); mixing them in one collection would make similarity
// search silently meaningless. Each provider gets its own collection instead.
function collectionName(provider: EmbeddingProvider): string {
  return provider === "gemini" ? BASE_COLLECTION_NAME : `${BASE_COLLECTION_NAME}_${provider}`;
}

let client: QdrantClient | null = null;
function getClient(): QdrantClient {
  if (!client) {
    client = new QdrantClient({
      url: process.env.QDRANT_URL || "http://localhost:6333",
      apiKey: process.env.QDRANT_API_KEY,
    });
  }
  return client;
}

const collectionsReady = new Map<EmbeddingProvider, Promise<void>>();
function ensureCollection(provider: EmbeddingProvider): Promise<void> {
  let ready = collectionsReady.get(provider);
  if (!ready) {
    ready = (async () => {
      const qdrant = getClient();
      const name = collectionName(provider);
      const { exists } = await qdrant.collectionExists(name);
      if (!exists) {
        await qdrant.createCollection(name, {
          vectors: { size: EMBEDDING_DIMS[provider], distance: "Cosine" },
        });
      }
    })();
    collectionsReady.set(provider, ready);
  }
  return ready;
}

export async function upsertChunks(
  provider: EmbeddingProvider,
  points: { id: string; vector: number[]; payload: ChunkPayload }[]
): Promise<void> {
  if (points.length === 0) return;
  await ensureCollection(provider);
  await getClient().upsert(collectionName(provider), {
    wait: true,
    points: points.map((p) => ({
      id: p.id,
      vector: p.vector,
      payload: p.payload as unknown as Record<string, unknown>,
    })),
  });
}

export async function queryTopK(
  provider: EmbeddingProvider,
  vector: number[],
  k = 5
): Promise<ScoredChunk[]> {
  await ensureCollection(provider);
  const result = await getClient().query(collectionName(provider), {
    query: vector,
    limit: k,
    with_payload: true,
  });
  return result.points.map((pt) => ({
    score: pt.score,
    payload: pt.payload as unknown as ChunkPayload,
  }));
}
