import { readFile, readdir } from "fs/promises";
import path from "path";
import { randomUUID } from "crypto";
import { PDFParse } from "pdf-parse";
import { HumanMessage } from "@langchain/core/messages";
import { createLLM } from "../llm";
import { embedDocuments } from "./embeddings";
import { upsertChunks, deleteBySource, ChunkPayload } from "./vectorstore";

const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const MAX_CHUNK_CHARS = 1500;

// Sentence splitting can't shrink punctuation-free text (tables, lists, code,
// gibberish), which used to yield chunks 3x over budget and blow LLM token
// limits at generation time. Falls back to whitespace so no piece exceeds maxChars.
function splitOnWords(text: string, maxChars: number): string[] {
  const out: string[] = [];
  let buf = "";
  for (const word of text.split(/\s+/)) {
    if (buf && buf.length + 1 + word.length > maxChars) {
      out.push(buf);
      buf = word;
    } else {
      buf = buf ? `${buf} ${word}` : word;
    }
  }
  if (buf) out.push(buf);
  return out;
}

// Paragraph-based chunker: keeps whole paragraphs together up to a size budget;
// only falls back to sentence-splitting a paragraph that overflows the budget alone.
export function chunkText(text: string, maxChars = MAX_CHUNK_CHARS): string[] {
  const paragraphs = text
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);

  const chunks: string[] = [];
  let current = "";
  const flush = () => {
    if (current) {
      chunks.push(current);
      current = "";
    }
  };

  for (const paragraph of paragraphs) {
    if (paragraph.length > maxChars) {
      flush();
      const sentences = paragraph
        .split(/(?<=[.!?])\s+/)
        .flatMap((sentence) => (sentence.length > maxChars ? splitOnWords(sentence, maxChars) : [sentence]));
      let buf = "";
      for (const sentence of sentences) {
        const candidate = buf ? `${buf} ${sentence}` : sentence;
        if (candidate.length > maxChars && buf) {
          chunks.push(buf);
          buf = sentence;
        } else {
          buf = candidate;
        }
      }
      if (buf) chunks.push(buf);
      continue;
    }

    const candidate = current ? `${current}\n\n${paragraph}` : paragraph;
    if (candidate.length > maxChars && current) {
      chunks.push(current);
      current = paragraph;
    } else {
      current = candidate;
    }
  }
  flush();
  return chunks;
}

async function extractPdfText(buffer: Buffer): Promise<string> {
  const parser = new PDFParse({ data: buffer });
  try {
    const result = await parser.getText();
    return result.text;
  } finally {
    await parser.destroy();
  }
}

// Captions the image with a vision-capable LLM instead of a separate CLIP pipeline,
// so the caption can be embedded with the same text embedding model as everything else.
async function captionImage(buffer: Buffer, mimeType: string): Promise<string> {
  const llm = createLLM({ type: "gemini", model: "gemini-3.6-flash", temperature: 0.2 });
  const message = new HumanMessage({
    content: [
      {
        type: "text",
        text: "Describe this image factually and in detail, as a caption for a search index. Mention visible text, objects, people, charts, and context.",
      },
      {
        type: "image_url",
        image_url: { url: `data:${mimeType};base64,${buffer.toString("base64")}` },
      },
    ],
  });
  const response = await llm.invoke([message]);
  return response.content as string;
}

export interface IngestResult {
  source: string;
  type: "text" | "image-caption";
  chunksUpserted: number;
  embeddingProvider?: "gemini" | "cohere";
}

export async function ingestBuffer(buffer: Buffer, filename: string): Promise<IngestResult> {
  const ext = path.extname(filename).toLowerCase();

  let type: "text" | "image-caption";
  let chunks: string[];

  if (ext === ".pdf") {
    type = "text";
    chunks = chunkText(await extractPdfText(buffer));
  } else if (ext in IMAGE_MIME) {
    type = "image-caption";
    chunks = [await captionImage(buffer, IMAGE_MIME[ext])];
  } else {
    throw new Error(`Unsupported file type: ${ext}`);
  }

  chunks = chunks.filter((c) => c.trim().length > 0);
  if (chunks.length === 0) {
    return { source: filename, type, chunksUpserted: 0 };
  }

  const { vectors, provider } = await embedDocuments(chunks);
  const points = chunks.map((text, i) => ({
    id: randomUUID(),
    vector: vectors[i],
    payload: { source: filename, chunkIndex: i, text, type } satisfies ChunkPayload,
  }));

  // Write the new copy first, then drop older points for this file (no duplicates, and a
  // failed upsert never loses the existing copy).
  await upsertChunks(provider, points);
  await deleteBySource(filename, points.map((p) => p.id));
  return { source: filename, type, chunksUpserted: points.length, embeddingProvider: provider };
}

async function walkFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walkFiles(fullPath)));
    } else if (entry.name !== ".gitkeep") {
      files.push(fullPath);
    }
  }
  return files;
}

export interface IngestCorpusSummary {
  filesProcessed: number;
  filesSkipped: number;
  chunksUpserted: number;
  results: IngestResult[];
}

export async function ingestCorpusDir(dirPath: string): Promise<IngestCorpusSummary> {
  const files = await walkFiles(dirPath);
  const results: IngestResult[] = [];
  let filesSkipped = 0;

  for (const filePath of files) {
    const ext = path.extname(filePath).toLowerCase();
    if (ext !== ".pdf" && !(ext in IMAGE_MIME)) {
      filesSkipped++;
      continue;
    }
    const buffer = await readFile(filePath);
    const relativeName = path.relative(dirPath, filePath);
    results.push(await ingestBuffer(buffer, relativeName));
  }

  return {
    filesProcessed: results.length,
    filesSkipped,
    chunksUpserted: results.reduce((sum, r) => sum + r.chunksUpserted, 0),
    results,
  };
}
