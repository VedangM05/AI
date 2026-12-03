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

const PROVIDERS: EmbeddingProvider[] = ["gemini", "cohere"];

// Re-ingesting a file replaces it: drop every existing point for this source first.
// `keepIds` are points just written for this source; everything else under it is removed,
// so a failed upsert never leaves the document missing.
export async function deleteBySource(source: string, keepIds: string[] = []): Promise<void> {
  for (const provider of PROVIDERS) {
    const name = collectionName(provider);
    if (!(await getClient().collectionExists(name)).exists) continue;
    await getClient().delete(name, {
      wait: true,
      filter: {
        must: [{ key: "source", match: { value: source } }],
        ...(keepIds.length > 0 && { must_not: [{ has_id: keepIds }] }),
      },
    });
  }
}

export interface DocumentInfo {
  source: string;
  type: ChunkPayload["type"];
  chunks: number;
  provider: EmbeddingProvider;
}

export async function listDocuments(): Promise<DocumentInfo[]> {
  const docs = new Map<string, DocumentInfo>();
  for (const provider of PROVIDERS) {
    const name = collectionName(provider);
    if (!(await getClient().collectionExists(name)).exists) continue;
    let offset: string | number | null | undefined;
    do {
      const page = await getClient().scroll(name, { limit: 500, offset: offset ?? undefined, with_payload: ["source", "type"], with_vector: false });
      for (const pt of page.points) {
        const { source, type } = pt.payload as unknown as ChunkPayload;
        const key = `${provider}:${source}`;
        const d = docs.get(key) ?? { source, type, chunks: 0, provider };
        d.chunks++;
        docs.set(key, d);
      }
      offset = page.next_page_offset as string | number | null | undefined;
    } while (offset !== null && offset !== undefined);
  }
  return [...docs.values()].sort((a, b) => a.source.localeCompare(b.source));
}

export async function pingQdrant(): Promise<void> {
  await getClient().getCollections();
}
