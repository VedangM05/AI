# Council of AI

A multimodal Retrieval-Augmented Generation chatbot: ingest PDFs and images into a
vector store, then ask questions that are answered strictly from retrieved evidence,
with sources cited under every answer. A hallucination-detection/verification layer
is planned as Phase 3 (not built yet — see status below).

## Status

- **Phase 1 — Ingestion**: done. PDFs are parsed and chunked; images are captioned by
  a vision LLM and the caption is embedded like any other text. `/api/ingest` upserts
  into Qdrant.
- **Phase 2 — Grounded generation**: done. `/api/chat` retrieves top-k evidence for
  the question and generates an answer that cites which chunks it used, refusing to
  answer when the corpus doesn't cover the question. The chat UI (`/chat`) is built
  with shadcn/ui: a citation list expands under each answer, and a knowledge-base
  upload sheet ingests files without leaving the page.
- **Phase 3 — Verification**: not started. Answers are grounded by prompt instruction
  only; there's no separate claim-decomposition/entailment check yet, so a wrong
  refusal or an overlooked hallucination is still possible.

## Setup

1. Copy `.env.local.example` to `.env.local` and fill in:
   - `GROQ_API_KEY` — chat generation (free tier). Get one at
     [console.groq.com](https://console.groq.com).
   - `GOOGLE_API_KEY` — embeddings + image captioning (free tier). Get one at
     [aistudio.google.com/app/apikey](https://aistudio.google.com/app/apikey). Uses
     `gemini-embedding-001` for embeddings and `gemini-3.6-flash` for vision
     captioning at ingestion time (images aren't embedded directly; they're
     captioned, then the caption is embedded like any other text).
   - `QDRANT_URL` / `QDRANT_API_KEY` — a Qdrant vector store. For local dev:
     ```bash
     docker run -d -p 6333:6333 --name qdrant qdrant/qdrant
     ```
     and leave `QDRANT_URL=http://localhost:6333`. For Qdrant Cloud, use your cluster
     URL and API key instead.
   - `OPENAI_API_KEY` is optional — only used if you pick `"openai"` as a chat
     provider (see `src/lib/llm.ts`); not required for RAG.

2. Install dependencies and run the dev server:
   ```bash
   npm install
   npm run dev
   ```
   Open [http://localhost:3000/chat](http://localhost:3000/chat).

3. Ingest a document. Either drop PDFs/images into `/corpus` at the repo root (its
   contents are gitignored; the folder itself is tracked) and ingest the whole
   folder:
   ```bash
   curl -X POST http://localhost:3000/api/ingest
   ```
   or use the "Add to knowledge base" button in the chat UI, or upload a single file
   directly:
   ```bash
   curl -X POST http://localhost:3000/api/ingest -F "file=@/path/to/doc.pdf"
   ```

4. Ask a question in the chat UI. An answer grounded in the corpus cites its sources
   under an expandable "N sources" toggle; a question the corpus doesn't cover gets a
   plain "I don't know" instead of an invented answer.

Sanity-check the paragraph chunker without any API keys or services:
```bash
npx tsx scripts/check-chunker.ts
```

## Architecture

```
Corpus (PDFs, images)  ──┐
                          ├─▶ ingest.ts ─▶ embeddings.ts ─▶ vectorstore.ts (Qdrant)
User upload ──────────────┘

User question ─▶ retrieve.ts (embed query, top-k search) ─▶ generate.ts (grounded
                  prompt + cited answer) ─▶ /api/chat response (reply + sources)
```

- `src/lib/rag/ingest.ts` — PDF text extraction (`pdf-parse`) and image captioning
  (Gemini vision), paragraph-based chunking.
- `src/lib/rag/embeddings.ts` — wraps Gemini's `gemini-embedding-001`.
- `src/lib/rag/vectorstore.ts` — Qdrant client, collection setup, upsert, top-k query.
- `src/lib/rag/retrieve.ts` / `src/lib/rag/generate.ts` — query embedding + retrieval,
  and grounded-prompt generation via the shared multi-provider `createLLM()` factory
  (`src/lib/llm.ts`, supports Groq/OpenAI/Gemini/Ollama).
- `src/lib/rag-graph.ts` — LangGraph `StateGraph` wiring retrieve → generate; this is
  what `/api/chat` invokes.
- `src/app/chat/page.tsx` — shadcn/ui chat interface (message list, citation
  collapsibles, upload sheet).

## Troubleshooting

**Error: API key error**
- Check `GROQ_API_KEY` and `GOOGLE_API_KEY` are set in `.env.local` and valid.

**Error: Connection error / fetch failed**
- Qdrant isn't reachable — confirm it's running (`curl http://localhost:6333/healthz`)
  and `QDRANT_URL` is correct.

**Answers always say "I don't know"**
- The corpus is probably empty, or the question isn't covered by what's ingested.
  Check with a manual top-k query, or ingest more documents.

## License

MIT
