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
  answer with that feedback (capped at 2 retries). If fewer than half the claims are
  supported after the retries, it refuses ("I couldn't produce an answer I could
  verify...") instead of shipping a guess; otherwise it ships the best attempt with
  the unsupported claims flagged. A bare "I don't know" is second-guessed once: if the judge finds the evidence does answer the question, the answer is regenerated. Follow-up questions are rewritten into standalone
  search queries (`rag/rewrite.ts`) before retrieval. There is no retrieval score
  cutoff: measured Gemini cosine scores for gibberish (~0.6) overlapped in-domain
  ones (0.5-0.68), so a threshold can't separate them; the verifier does that job. The chat
  UI shows a "N/M claims grounded" badge with a tooltip and an expandable per-claim
  breakdown. `scripts/evaluate.ts` runs a labeled Q&A set through the pipeline and
  reports Retrieval Precision@k, Groundedness Score, Hallucination Rate, and
  end-to-end QA accuracy. Not built: a separate NLI model for entailment (uses the
  same LLM-as-judge as generation, documented as a stretch goal) and an aggregate
  eval dashboard page.

- **Conversation history, run recorder, checkpoints**: done. Chats persist in a local
  SQLite file (`.data/council.db`, gitignored) under an anonymous cookie-scoped
  session; the `/chat` sidebar lists past threads and reopens them. Every graph run is
  recorded node by node (timings + details, shown as a "Run trace" under each answer)
  and checkpointed to `.data/checkpoints.db`, so a run that fails mid-flight shows a
  "Resume from checkpoint" button instead of starting over.
- **General-knowledge routing and strict mode**: done. After retrieval a router decides
  whether the question is about your documents (strict, claim-verified path) or general
  knowledge (answered by the model, labeled unverified, no sources). A "Strict" toggle
  turns the general path off. Details under "Operations".
- **Production hardening**: done for a single-server deployment (rate limits, size caps,
  shared Basic-auth login, health/metrics, retention, CI). Not done: per-user accounts,
  rate limits shared across processes, alerting, reranking, and a measured full-size eval
  (see "Evaluation" for what has and hasn't been run).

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

Run the end-to-end suite and the stress/pipeline test (long PDF with buried facts +
gibberish PDF; checks ingest, retrieval, history, recorder and resume). Both need the
dev server + Qdrant up and remove their own fixtures from Qdrant when done:
```bash
npx tsx --env-file=.env.local scripts/e2e-test.ts
npx tsx --env-file=.env.local scripts/pipeline-test.ts --pages 30
```

Run the live guard test (async ingest, dedupe, document delete, size caps, rate limit,
health/metrics, and Basic auth when `APP_USER`/`APP_PASSWORD` are set). It trips the chat
rate limiter on purpose, so wait about a minute before running other tests:
```bash
npx tsx scripts/check-guards.ts                      # offline
npx tsx --env-file=.env.local scripts/guards-test.ts # needs dev server + Qdrant
```

Run the evals (see "Evaluation" below for what they measure):
```bash
npx tsx --env-file=.env.local scripts/evaluate.ts         # ~165 questions, resumable
npx tsx --env-file=.env.local scripts/eval-verifier.ts    # judge vs. known-wrong answers
npx tsx --env-file=.env.local scripts/eval-router.ts      # kb vs. general routing
```

## Operations

- **Documents**: `GET /api/documents` lists the knowledge base, `DELETE
  /api/documents?source=name.pdf` removes one; both are in the "Add to knowledge base"
  panel. Re-ingesting a filename *replaces* it (no duplicates). `POST /api/ingest?async=1`
  returns `202 {jobId}` immediately and ingests in the background (poll
  `GET /api/ingest?jobId=`); the UI uses this. Background jobs need a persistent Node
  server (`next start`), not a serverless deployment.
- **Access control**: set `APP_USER` and `APP_PASSWORD` to require HTTP Basic auth on
  every page and API route (`src/proxy.ts`). `/api/health` stays open. This is a single
  shared login, not per-user accounts; sessions are still anonymous cookies.
- **Limits** (env overrides in parentheses): 20 chat requests/minute per client
  (`CHAT_PER_MINUTE`), 200 messages/day per session (`DAILY_CHAT_LIMIT`), 4000-character
  messages, 30 uploads/hour (`INGEST_PER_HOUR`), 20 MB uploads (`MAX_UPLOAD_MB`). Limits
  are in-memory and per process, and clients are told apart by `X-Forwarded-For` only when
  `TRUST_PROXY=1` (otherwise everyone shares one bucket). Provider 429s return HTTP 429 with a `Retry-After`
  parsed from the provider's message; Groq calls retry with backoff first.
- **Routing**: after retrieval, a router decides whether a question is about your
  documents or general knowledge (`src/lib/rag/route.ts`). Documents questions take the
  strict path (evidence only, claim-checked, refuse when unsupported). General questions
  (capital cities, coding help, chit-chat) are answered by the model and labeled "General
  knowledge · not from your documents, not verified" with no sources. A question naming
  something from the retrieved passages (two adjacent capitalized words, or an identifier
  like `Ferrite-A`) goes to the strict path deterministically; otherwise an LLM decides, and
  an explicit pointer at your own materials ("this document", "my resume") also goes to the strict path; any router failure falls back to the strict path. General answers are not fact-checked.
- **Strict mode**: the "Strict" button in the header (remembered in the browser) makes the
  assistant answer only from your documents; the router is skipped and general questions get
  "I don't know". Set `STRICT_ONLY=1` to force it for everyone.
- **Generator model**: Groq `openai/gpt-oss-120b` by default; set `GROQ_MODEL` (for
  example `openai/gpt-oss-20b`) to use another. The free Groq tier caps each model at
  200,000 tokens/day and 8,000 tokens/minute, so heavy use hits HTTP 429 (see
  Troubleshooting).
- **Judge model**: claims are judged by Gemini (`JUDGE_MODEL`, default
  `gemini-3.5-flash-lite`), not the Groq generator, so the two don't share blind spots.
  The free Gemini tier allows 15 requests/minute, so judge calls are spaced
  `JUDGE_MIN_INTERVAL_MS` apart (default 4200; set 0 on a paid key). If Gemini fails it
  falls back to Groq with a warning in the server log.
- **Retention**: at startup the server deletes checkpoints of completed runs older than a
  day (a finished run can't be resumed) and of any run older than 30 days, and finished ingest
  jobs older than a week. Run rows and message traces are kept.
- **Monitoring**: `GET /api/health` (db + Qdrant, 503 on failure) and `GET
  /api/metrics?hours=24` (run counts, errors, p50/p95 latency, average regenerations,
  refusals).
- **CI**: `.github/workflows/ci.yml` runs typecheck, lint, the offline checks and the
  build on every push. The live suites need keys, Qdrant and macOS `cupsfilter`, so they
  are run locally, not in CI.

## Architecture

```
Corpus (PDFs, images)  ──┐
                          ├─▶ ingest.ts ─▶ embeddings.ts ─▶ vectorstore.ts (Qdrant)
User upload ──────────────┘

User question ─▶ rewrite.ts (standalone query) ─▶ retrieve.ts (embed query, top-k
                  search) ─▶ route.ts ─┬─▶ general: generate.ts (model answer,
                  labeled unverified) ─▶ /api/chat response
                                       └─▶ documents: generate.ts (grounded prompt
                  + cited answer) ─▶ verify.ts (decompose into claims, judge each
                  against the evidence) ─┬─▶ unsupported claims left, retries
                  remain? loop back to generate.ts with that feedback
                                         └─▶ otherwise: /api/chat response
                  (reply + sources + per-claim verdicts)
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
- `src/lib/rag/rewrite.ts` — rewrites follow-ups into standalone search queries.
- `src/lib/rag/route.ts` — documents vs. general-knowledge routing.
- `src/lib/rag/verify.ts` — claim decomposition + LLM-as-judge entailment check
  against the retrieved evidence (Gemini judge, Groq fallback).
- `src/lib/rag-graph.ts` — LangGraph `StateGraph` wiring retrieve → route → generate →
  verify, with a conditional edge back to generate for bounded regeneration (or
  route → answer-general for general questions); this is what `/api/chat` invokes.
- `src/lib/guard.ts`, `src/proxy.ts` — rate limits, size caps, Basic auth.
- `src/lib/db.ts` — SQLite (`node:sqlite`) store for sessions, threads, messages and
  per-run event traces.
- `src/app/chat/page.tsx` — shadcn/ui chat interface (thread sidebar, message list,
  citation collapsibles, groundedness badge + tooltip, run trace, upload sheet).
- `scripts/evaluate.ts` — labeled-Q&A eval harness (see "Evaluation" below).
- `scripts/e2e-test.ts`, `scripts/pipeline-test.ts`, `scripts/guards-test.ts`,
  `scripts/check-chunker.ts`, `scripts/check-guards.ts` — end-to-end, stress, guard and
  offline self-checks. `scripts/eval-*.ts` — the evals.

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
sides of the *same* provider for a given operation. Retrieval searches both collections (when `COHERE_API_KEY` is set) and merges by
score, so documents ingested during a Gemini outage are still found. The
limitation: if Gemini is down at query time, Cohere's collection only has whatever
was ingested while Gemini was *also* down, and cross-model scores aren't strictly
comparable. `IngestResult.embeddingProvider`
tells you which provider a given `/api/ingest` call actually used.

## Evaluation

`scripts/evaluate.ts` generates ~37 small fictional documents and ~165 labeled questions
(a third unanswerable) from a seed, ingests them under `eval-*` filenames, and runs the
questions through the live pipeline. Categories: lookup, paraphrase, near-duplicate
distractors, arithmetic, multi-hop across documents, superseded facts, negation, prompt
injection inside a document, follow-ups needing query rewriting, unanswerable questions
(near-topic and off-topic), and questions about your real KB document (the resume).
It reports retrieval hit rate@5, overall/answerable accuracy, false refusals, correct
abstention, groundedness, hallucinated answers, and **verifier misses** (wrong answers
shipped with every claim "supported"). Results are cached in `.data/eval/seed<N>.json`
and each run only asks questions without a result yet, so a provider quota limit just
pauses it: re-run the same command later (`--max N` caps a run, `--fresh` starts over,
`--seed` changes the corpus). Fixtures from the eval are deleted from Qdrant afterwards.
It uploads ~40 fixture files per run, which exceeds the default 30 uploads/hour limit, so
start the dev server with `INGEST_PER_HOUR=1000` (e.g. in `.env.local`) before running it.

`scripts/eval-verifier.ts` tests the judge directly: 16 hand-written correct/wrong answers
plus model-generated pairs (a Groq model writes a faithful answer and the same answer with
one injected error: number, name, negation or invented detail; an injection only counts
if the inserted text is verifiably absent from the passage). It reports the share of wrong
answers caught and false alarms on correct ones, by error type.

```bash
npx tsx --env-file=.env.local scripts/evaluate.ts
npx tsx --env-file=.env.local scripts/eval-verifier.ts
```

### Eval status (what has actually been measured)

All numbers are on a seeded fictional corpus (37 generated documents, one real document),
not on real-world documents. Generator `openai/gpt-oss-120b`, judge Gemini
`gemini-3.5-flash-lite`. Results are cached in `.data/eval/seed1.json`; the first 62 questions
were answered before the false-refusal check below was added, the remaining 106 after.

- **Documents path, full set (168 questions, 12 categories)**: 165 of 168 correct (98.2%).
  0 hallucinated answers, 45 of 45 unanswerable questions correctly refused, 168 of 168 routed
  correctly, 100% of claims grounded (154/154). Retrieval hit rate@5 is 97.3% (109/112).
  The 3 misses (two multi-hop, one real-document question) are all retrieval misses: the
  evidence was not in the top 5, so the model said "I don't know" rather than guessing.
  Multi-hop is the weak category (5 of 7).
- **Router**: 14 of 14. One case ("Summarize this document") was misrouted to general
  knowledge at first; a deterministic rule for explicit references to your own materials
  ("this document", "my resume") fixed it. That case was fixed after it failed, so treat 14/14
  as a development result, not a held-out one.
- **Verifier** (strict judge, no fallback), one complete run: 9 of 10 hand-written wrong
  answers caught (missed a negation flip) and 0 of 6 false alarms; 29 of 30 model-generated
  wrong answers caught (missed one name change) and 2 of 30 correct answers flagged. Both
  false alarms were claims that fused two separate filler sentences of the passage ("the
  library ... covered by local newspapers"), so the cause is claim decomposition, not the
  judge. An attempted prompt fix was not validated (the Gemini daily quota ran out partway
  through the re-run and the partial result looked no better), so it was reverted. Single run,
  temperature 0, but the injected errors are synthetic and mostly numeric.
- **False refusals**: a bare "I don't know." makes no claims, so claim checking used to pass
  it. After the first attempt, a refusal now gets one answerability check by the judge; if the
  evidence does answer the question, the answer is regenerated once and verified as usual
  (`falseRefusal` in the run trace). `scripts/check-refusal.ts` tests this against the live
  judge. Its effect on the false-refusal rate has not been measured separately: the 3
  misses in the full run were retrieval misses, which this check cannot fix.

Not covered: real-world documents, human-labelled questions, a stronger or paid judge,
and repeated runs to measure run-to-run variance.

### Test status (final run, on the latest code)

| Check | Result |
|---|---|
| `npm run build` | passes, 8 routes |
| `tsc`, `eslint` | clean |
| `check-chunker`, `check-guards` (offline) | pass |
| `check-refusal` (live judge) | pass |
| `e2e-test` | 18 of 18 |
| `pipeline-test --pages 30` | 17 of 17 |
| `guards-test` | 12 of 12 (auth checks skipped: `APP_USER`/`APP_PASSWORD` unset; an earlier run with auth on passed 15 of 15) |

These are pass/fail tests and all pass. The evals above are measurements, not pass/fail:
`eval-verifier.ts` exits non-zero because it is not perfect (see Verifier above). One earlier
`e2e-test` run failed a single check ("strict mode still answers document questions", the model
answered "I don't know."); that is the false refusal the answerability check now catches, and
the run on the final code passed.

## Troubleshooting

**Error: API key error**
- Check `GROQ_API_KEY` and `GOOGLE_API_KEY` are set in `.env.local` and valid.

**Error: Connection error / fetch failed**
- Qdrant isn't reachable — confirm it's running (`curl http://localhost:6333/healthz`)
  and `QDRANT_URL` is correct.

**"The model provider's rate limit was reached" (HTTP 429)**
- A free-tier quota is used up (Groq: tokens/day per model; Gemini: requests/day).
  The `Retry-After` header and error details say how long. Wait, switch `GROQ_MODEL`,
  or move to a paid tier. Per-minute limits are retried automatically.

**Answers always say "I don't know"**
- If Strict mode is on, general questions get this by design. Turn it off in the header.
- The corpus is probably empty, or the question isn't covered by what's ingested.
  Check with a manual top-k query, or ingest more documents.

## License

MIT
