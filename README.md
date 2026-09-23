# Council of AI

A multimodal Retrieval-Augmented Generation chatbot: ingest PDFs and images into a
vector store, then ask questions that are answered strictly from retrieved evidence,
with sources cited and a claim-level groundedness check under every answer.

## Status

- **Phase 1 — Ingestion**: done. PDFs are parsed and chunked; images are captioned by
  a vision LLM and the caption is embedded like any other text. `/api/ingest` upserts
  into Qdrant.
- **Phase 2 — Grounded generation**: done. `/api/chat` retrieves top-k evidence for
  the question and generates an answer that cites which chunks it used, refusing to
  answer when the corpus doesn't cover the question. The chat UI (`/chat`) is built
  with shadcn/ui: a citation list expands under each answer, and a knowledge-base
  upload sheet ingests files without leaving the page.
- **Phase 3 — Verification**: done. Every answer is decomposed into atomic claims and
  each claim is checked for entailment against the retrieved evidence (LLM-as-judge,
  FActScore-style). If any claim comes back unsupported, the graph regenerates the
  answer with that feedback (capped at 2 retries), then ships the best attempt with
  whatever's still unsupported visibly flagged rather than looping forever. The chat
  UI shows a "N/M claims grounded" badge with a tooltip and an expandable per-claim
  breakdown. `scripts/evaluate.ts` runs a labeled Q&A set through the pipeline and
  reports Retrieval Precision@k, Groundedness Score, Hallucination Rate, and
  end-to-end QA accuracy. Not built: a separate NLI model for entailment (uses the
  same LLM-as-judge as generation, documented as a stretch goal) and an aggregate
  eval dashboard page.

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
   - `COHERE_API_KEY` is optional but recommended — a free trial key
     ([dashboard.cohere.com](https://dashboard.cohere.com)) used as a fallback when
     Gemini's embedding rate limit trips. See "Embedding fallback" below for how
     this affects retrieval.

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
   under an expandable "N sources" toggle, next to a "N/M claims grounded" badge; a
   question the corpus doesn't cover gets a plain "I don't know" instead of an
   invented answer.

Sanity-check the paragraph chunker without any API keys or services:
```bash
npx tsx scripts/check-chunker.ts
```

Run the eval suite (ingests its own labeled fixtures, needs the dev server + Qdrant
up — see "Evaluation" below for what it measures):
```bash
npx tsx --env-file=.env.local scripts/evaluate.ts
```

## Architecture

```
Corpus (PDFs, images)  ──┐
                          ├─▶ ingest.ts ─▶ embeddings.ts ─▶ vectorstore.ts (Qdrant)
User upload ──────────────┘

User question ─▶ retrieve.ts (embed query, top-k search) ─▶ generate.ts (grounded
                  prompt + cited answer) ─▶ verify.ts (decompose into claims,
                  judge each against the evidence) ─┬─▶ unsupported claims left,
                  retries remain? loop back to generate.ts with that feedback
                                                     └─▶ otherwise: /api/chat
                  response (reply + sources + per-claim verdicts)
```

- `src/lib/rag/ingest.ts` — PDF text extraction (`pdf-parse`) and image captioning
  (Gemini vision), paragraph-based chunking.
- `src/lib/rag/embeddings.ts` — wraps Gemini's `gemini-embedding-001`, with a
  Cohere `embed-english-v3.0` fallback (see "Embedding fallback" below).
- `src/lib/rag/vectorstore.ts` — Qdrant client, collection setup, upsert, top-k
  query. One collection per embedding provider (see below).
- `src/lib/rag/retrieve.ts` / `src/lib/rag/generate.ts` — query embedding + retrieval,
  and grounded-prompt generation via the shared multi-provider `createLLM()` factory
  (`src/lib/llm.ts`, supports Groq/OpenAI/Gemini/Ollama).
- `src/lib/rag/verify.ts` — claim decomposition + LLM-as-judge entailment check
  against the retrieved evidence.
- `src/lib/rag-graph.ts` — LangGraph `StateGraph` wiring retrieve → generate → verify,
  with a conditional edge back to generate for bounded regeneration; this is what
  `/api/chat` invokes.
- `src/app/chat/page.tsx` — shadcn/ui chat interface (message list, citation
  collapsibles, groundedness badge + tooltip, upload sheet).
- `scripts/evaluate.ts` — labeled-Q&A eval harness (see "Evaluation" below).

## Embedding fallback

Gemini's free-tier embedding rate limit is low enough to trip during normal use
(e.g. ingesting a document, then immediately asking a question). Two mitigations:

- **Self-throttling**: `embeddings.ts` spaces out its own Gemini calls by at least
  4s, so we don't trip a limit we could avoid by just being slower.
- **Cohere fallback**: if a Gemini embedding call still fails, it falls back to
  Cohere's `embed-english-v3.0` (set `COHERE_API_KEY` to enable this).

Gemini (3072-dim) and Cohere (1024-dim) embeddings are different vector spaces —
mixing them in one Qdrant collection would make similarity search silently return
garbage instead of erroring, which is worse than the rate limit it would "fix".
So each provider gets its own collection (`council_of_ai_corpus` for Gemini,
`council_of_ai_corpus_cohere` for Cohere), and ingestion/retrieval always use both
sides of the *same* provider for a given operation. The honest limitation: if
Gemini is down at query time but a document was only ever ingested via Gemini
(the common case), that query won't find it — Cohere's collection only has
whatever was ingested while Gemini was *also* down. `IngestResult.embeddingProvider`
tells you which provider a given `/api/ingest` call actually used.

## Evaluation

`scripts/evaluate.ts` runs a small hand-built, labeled Q&A set through the live
pipeline (real HTTP calls to `/api/ingest` and `/api/chat`, same as
`scripts/e2e-test.ts`) and reports four metrics:

- **Retrieval Precision@k** — for questions with a known source document, the
  fraction where that document actually appeared in the top-k retrieved chunks.
- **Groundedness Score** — across all answers' verified claims, the fraction
  judged `supported` by the evidence (from the same `verify.ts` pass `/api/chat`
  runs on every real request).
- **Hallucination Rate** — the fraction of answers that still had at least one
  unsupported claim after all regeneration retries were exhausted.
- **End-to-end QA Accuracy** — the fraction of answers that contain the expected
  fact (or, for the one deliberately out-of-corpus question, correctly refuse).

Each run ingests its own fixtures with a random fact and a random per-run filename
suffix (e.g. `eval-revenue-8662.pdf`), and **deletes every point from its own prior
runs** (matching `payload.source` starting with `eval-`) before ingesting new ones.
Both matter for reproducibility: the eval facts all follow near-identical sentence
templates ("X stands Y meters tall", "X softens at Y degrees"), so without cleanup
they cluster tightly enough in embedding space that a stale fixture from an earlier
run can land in this run's top-k and get reported as a genuine multi-source
conflict — a real failure mode this script hit and fixed against itself during
development. Real, non-eval corpus content (different filenames) is never touched.

```bash
npx tsx --env-file=.env.local scripts/evaluate.ts
```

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
