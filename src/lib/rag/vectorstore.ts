import { QdrantClient } from "@qdrant/js-client-rest";
import { EMBEDDING_DIM } from "./embeddings";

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

const COLLECTION_NAME = process.env.QDRANT_COLLECTION || "council_of_ai_corpus";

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

let collectionReady: Promise<void> | null = null;
function ensureCollection(): Promise<void> {
  if (!collectionReady) {
    collectionReady = (async () => {
      const qdrant = getClient();
      const { exists } = await qdrant.collectionExists(COLLECTION_NAME);
      if (!exists) {
        await qdrant.createCollection(COLLECTION_NAME, {
          vectors: { size: EMBEDDING_DIM, distance: "Cosine" },
        });
      }
    })();
  }
  return collectionReady;
}

export async function upsertChunks(
  points: { id: string; vector: number[]; payload: ChunkPayload }[]
): Promise<void> {
  if (points.length === 0) return;
  await ensureCollection();
  await getClient().upsert(COLLECTION_NAME, {
    wait: true,
    points: points.map((p) => ({
      id: p.id,
      vector: p.vector,
      payload: p.payload as unknown as Record<string, unknown>,
    })),
  });
}

export async function queryTopK(vector: number[], k = 5): Promise<ScoredChunk[]> {
  await ensureCollection();
  const result = await getClient().query(COLLECTION_NAME, {
    query: vector,
    limit: k,
    with_payload: true,
  });
  return result.points.map((pt) => ({
    score: pt.score,
    payload: pt.payload as unknown as ChunkPayload,
  }));
}
