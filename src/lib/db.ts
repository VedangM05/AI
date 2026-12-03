import { randomUUID } from "crypto";
import { mkdirSync } from "fs";
import path from "path";
// node:sqlite is experimental as of Node 22-23 (no native-module install step,
// unlike better-sqlite3) -- fine for this project's local/single-instance scope.
// Upgrade path if that ever matters: swap this file for better-sqlite3 or a
// hosted Postgres, same function signatures below.
import { DatabaseSync } from "node:sqlite";

const DATA_DIR = path.join(process.cwd(), ".data");
const DB_PATH = path.join(DATA_DIR, "council.db");

let db: DatabaseSync | null = null;
function getDb(): DatabaseSync {
  if (!db) {
    mkdirSync(DATA_DIR, { recursive: true });
    db = new DatabaseSync(DB_PATH);
    db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS threads (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id),
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_id TEXT NOT NULL REFERENCES threads(id),
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        sources TEXT,
        verification TEXT,
        run_id TEXT,
        created_at INTEGER NOT NULL
      );
      -- Session recorder: one row per graph run, with per-node events. A row
      -- stuck at status='running' is a run that crashed mid-flight.
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id),
        status TEXT NOT NULL,
        events TEXT NOT NULL DEFAULT '[]',
        error TEXT,
        started_at INTEGER NOT NULL,
        finished_at INTEGER
      );
      -- Background ingest jobs (POST /api/ingest?async=1).
      CREATE TABLE IF NOT EXISTS ingest_jobs (
        id TEXT PRIMARY KEY,
        filename TEXT NOT NULL,
        status TEXT NOT NULL,
        chunks INTEGER,
        error TEXT,
        created_at INTEGER NOT NULL,
        finished_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id);
      CREATE INDEX IF NOT EXISTS idx_threads_session ON threads(session_id);
    `);
    // A job still 'running' at startup belonged to a process that died.
    db.prepare("UPDATE ingest_jobs SET status='error', error='Interrupted by a server restart', finished_at=? WHERE status IN ('queued','running')").run(Date.now());
  }
  return db;
}

export interface RunEvent {
  node: string;
  ms: number;
  detail: Record<string, unknown>;
}

export interface RunTrace {
  runId: string;
  status: "running" | "ok" | "error";
  events: RunEvent[];
}

export interface StoredMessage {
  role: "user" | "assistant";
  content: string;
  sources?: unknown;
  verification?: unknown;
  runId?: string;
  trace?: RunTrace;
}

// LangGraph's SQLite checkpointer lives next to the app db (separate file: it
// manages its own schema).
export function checkpointPath(): string {
  mkdirSync(DATA_DIR, { recursive: true });
  return path.join(DATA_DIR, "checkpoints.db");
}

// Anonymous, cookie-scoped sessions -- no login. Validates a client-supplied
// session id against the store; issues a fresh one if missing or unknown, so a
// guessed/forged id can't be adopted as someone else's session.
export function ensureSession(candidateId: string | undefined): string {
  const database = getDb();
  if (candidateId) {
    const row = database.prepare("SELECT id FROM sessions WHERE id = ?").get(candidateId);
    if (row) return candidateId;
  }
  const id = randomUUID();
  database.prepare("INSERT INTO sessions (id, created_at) VALUES (?, ?)").run(id, Date.now());
  return id;
}

function threadBelongsToSession(threadId: string, sessionId: string): boolean {
  const row = getDb()
    .prepare("SELECT id FROM threads WHERE id = ? AND session_id = ?")
    .get(threadId, sessionId);
  return Boolean(row);
}

// Returns an existing thread id if it's owned by this session, otherwise
// creates a new one -- so a threadId from a different session/browser can't be
// hijacked and continued.
export function resolveThread(candidateId: string | undefined, sessionId: string): string {
  if (candidateId && threadBelongsToSession(candidateId, sessionId)) {
    return candidateId;
  }
  const id = randomUUID();
  getDb()
    .prepare("INSERT INTO threads (id, session_id, created_at) VALUES (?, ?, ?)")
    .run(id, sessionId, Date.now());
  return id;
}

export function getThreadMessages(threadId: string, sessionId: string): StoredMessage[] {
  if (!threadBelongsToSession(threadId, sessionId)) return [];
  const rows = getDb()
    .prepare(
      `SELECT m.role, m.content, m.sources, m.verification, m.run_id, r.status, r.events
       FROM messages m LEFT JOIN runs r ON r.id = m.run_id
       WHERE m.thread_id = ? ORDER BY m.id ASC`
    )
    .all(threadId) as {
    role: string;
    content: string;
    sources: string | null;
    verification: string | null;
    run_id: string | null;
    status: RunTrace["status"] | null;
    events: string | null;
  }[];
  return rows.map((r) => ({
    role: r.role as "user" | "assistant",
    content: r.content,
    sources: r.sources ? JSON.parse(r.sources) : undefined,
    verification: r.verification ? JSON.parse(r.verification) : undefined,
    trace:
      r.role === "assistant" && r.run_id && r.status && r.events
        ? { runId: r.run_id, status: r.status, events: JSON.parse(r.events) }
        : undefined,
  }));
}

export function appendMessage(threadId: string, message: StoredMessage): void {
  getDb()
    .prepare(
      "INSERT INTO messages (thread_id, role, content, sources, verification, run_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
    )
    .run(
      threadId,
      message.role,
      message.content,
      message.sources ? JSON.stringify(message.sources) : null,
      message.verification ? JSON.stringify(message.verification) : null,
      message.runId ?? null,
      Date.now()
    );
}

// Sidebar list: this session's threads, newest activity first, titled by the
// first user message. Threads with no messages (never got past creation) are hidden.
export function listThreads(sessionId: string) {
  return getDb()
    .prepare(
      `SELECT t.id,
              (SELECT content FROM messages WHERE thread_id = t.id AND role = 'user' ORDER BY id LIMIT 1) AS title,
              (SELECT MAX(created_at) FROM messages WHERE thread_id = t.id) AS updatedAt
       FROM threads t
       WHERE t.session_id = ? AND EXISTS (SELECT 1 FROM messages WHERE thread_id = t.id)
       ORDER BY updatedAt DESC`
    )
    .all(sessionId) as { id: string; title: string; updatedAt: number }[];
}

export function startRun(threadId: string): string {
  const id = randomUUID();
  getDb()
    .prepare("INSERT INTO runs (id, thread_id, status, started_at) VALUES (?, ?, 'running', ?)")
    .run(id, threadId, Date.now());
  return id;
}

export function finishRun(runId: string, status: "ok" | "error", events: RunEvent[], error?: string): void {
  getDb()
    .prepare("UPDATE runs SET status = ?, events = ?, error = ?, finished_at = ? WHERE id = ?")
    .run(status, JSON.stringify(events), error ?? null, Date.now(), runId);
}

// Ownership-checked lookup for resuming a failed run.
export function getRun(runId: string, sessionId: string) {
  const row = getDb()
    .prepare(
      `SELECT r.id, r.thread_id AS threadId, r.status, r.events FROM runs r
       JOIN threads t ON t.id = r.thread_id WHERE r.id = ? AND t.session_id = ?`
    )
    .get(runId, sessionId) as
    | { id: string; threadId: string; status: RunTrace["status"]; events: string }
    | undefined;
  return row && { ...row, events: JSON.parse(row.events) as RunEvent[] };
}

export interface IngestJob {
  id: string;
  filename: string;
  status: "queued" | "running" | "done" | "error";
  chunks: number | null;
  error: string | null;
}

export function createIngestJob(filename: string): string {
  const id = randomUUID();
  getDb().prepare("INSERT INTO ingest_jobs (id, filename, status, created_at) VALUES (?, ?, 'queued', ?)").run(id, filename, Date.now());
  return id;
}

export function updateIngestJob(id: string, status: IngestJob["status"], chunks?: number, error?: string): void {
  getDb()
    .prepare("UPDATE ingest_jobs SET status=?, chunks=?, error=?, finished_at=? WHERE id=?")
    .run(status, chunks ?? null, error ?? null, status === "done" || status === "error" ? Date.now() : null, id);
}

export function getIngestJob(id: string): IngestJob | null {
  const r = getDb().prepare("SELECT id, filename, status, chunks, error FROM ingest_jobs WHERE id=?").get(id) as IngestJob | undefined;
  return r ?? null;
}

// User messages this session has sent since `since` (epoch ms), for the daily quota.
export function countUserMessagesSince(sessionId: string, since: number): number {
  const r = getDb()
    .prepare("SELECT COUNT(*) AS n FROM messages m JOIN threads t ON t.id = m.thread_id WHERE t.session_id = ? AND m.role = 'user' AND m.created_at >= ?")
    .get(sessionId, since) as { n: number };
  return r.n;
}

// Aggregate health numbers for /api/metrics, over runs started since `since` (epoch ms).
export function runMetrics(since: number) {
  const d = getDb();
  const runs = d.prepare("SELECT status, events, started_at, finished_at FROM runs WHERE started_at >= ?").all(since) as {
    status: string; events: string; started_at: number; finished_at: number | null;
  }[];
  const ms = runs.filter((r) => r.finished_at).map((r) => r.finished_at! - r.started_at).sort((a, b) => a - b);
  const pctl = (p: number) => (ms.length ? ms[Math.min(ms.length - 1, Math.floor(p * ms.length))] : null);
  const regens = runs.map((r) => Math.max(0, (JSON.parse(r.events) as { node: string }[]).filter((e) => e.node === "generate").length - 1));
  const answers = d.prepare("SELECT COUNT(*) AS n FROM messages WHERE role='assistant' AND created_at >= ?").get(since) as { n: number };
  const refusals = d
    .prepare("SELECT COUNT(*) AS n FROM messages WHERE role='assistant' AND created_at >= ? AND content LIKE 'I couldn''t produce an answer I could verify%'")
    .get(since) as { n: number };
  const count = (status: string) => runs.filter((r) => r.status === status).length;
  return {
    runs: runs.length,
    ok: count("ok"),
    error: count("error"),
    stuckRunning: count("running"),
    latencyMs: { p50: pctl(0.5), p95: pctl(0.95) },
    avgRegenerations: runs.length ? regens.reduce((a, b) => a + b, 0) / runs.length : 0,
    answers: answers.n,
    refusals: refusals.n,
  };
}

export function dbPing(): void {
  getDb().prepare("SELECT 1").get();
}

// Retention for checkpoints.db, which otherwise grows forever (~5 KB per node step).
// A completed run can never be resumed, so its checkpoints are dead weight after a day;
// failed runs keep theirs for 30 days. The runs rows (and so the per-message traces) stay.
// Also drops old finished ingest-job rows. Safe to call repeatedly; failures are logged only.
export function pruneOldData(): { checkpointRuns: number } {
  try {
    const d = getDb();
    const now = Date.now();
    d.prepare("DELETE FROM ingest_jobs WHERE finished_at IS NOT NULL AND finished_at < ?").run(now - 7 * 86_400_000);
    const ids = (
      d.prepare("SELECT id FROM runs WHERE (status = 'ok' AND started_at < ?) OR started_at < ?").all(now - 86_400_000, now - 30 * 86_400_000) as { id: string }[]
    ).map((r) => r.id);
    if (ids.length === 0) return { checkpointRuns: 0 };
    const cp = new DatabaseSync(checkpointPath());
    try {
      cp.exec("PRAGMA busy_timeout = 5000");
      const del = (table: string) => cp.prepare(`DELETE FROM ${table} WHERE thread_id = ?`);
      const [a, b] = [del("checkpoints"), del("writes")];
      for (const id of ids) { a.run(id); b.run(id); }
    } finally {
      cp.close();
    }
    return { checkpointRuns: ids.length };
  } catch (err) {
    console.warn("pruneOldData failed:", err instanceof Error ? err.message : err);
    return { checkpointRuns: 0 };
  }
}
