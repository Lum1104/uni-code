import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { chmodSync, mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Adapter, ParsedSession, SourceRef } from './model.js';
import { buildMatchQuery, excerpt, hasCjk, indexableText, queryTerms } from './util.js';

export const SPEC_VERSION = 0;
/** Version of the text→FTS projection; bumping it triggers an index rebuild on open. */
const FTS_TRANSFORM = 'cjk-bigram-v1';

const SCHEMA = `
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT
);
CREATE TABLE IF NOT EXISTS sessions (
  id              TEXT PRIMARY KEY,
  agent           TEXT NOT NULL,
  native_id       TEXT NOT NULL,
  project_key     TEXT,
  cwd             TEXT,
  git_branch      TEXT,
  started_at      TEXT,
  ended_at        TEXT,
  title           TEXT,
  sidechain       INTEGER NOT NULL DEFAULT 0,
  source_path     TEXT NOT NULL,
  source_mtime_ms REAL,
  source_size     INTEGER,
  event_count     INTEGER NOT NULL DEFAULT 0,
  quarantined     INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_key, started_at);
CREATE INDEX IF NOT EXISTS idx_sessions_source  ON sessions(source_path);
CREATE TABLE IF NOT EXISTS events (
  session_id TEXT    NOT NULL,
  seq        INTEGER NOT NULL,
  ts         TEXT,
  kind       TEXT    NOT NULL,
  role       TEXT,
  text       TEXT,
  tool_name  TEXT,
  sidechain  INTEGER NOT NULL DEFAULT 0,
  raw        TEXT,
  PRIMARY KEY (session_id, seq)
);
CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
  text,
  session_id UNINDEXED,
  seq        UNINDEXED,
  tokenize = 'porter unicode61'
);
`;

export interface IngestStats {
  agent: string;
  discovered: number;
  ingested: number;
  unchanged: number;
  skipped: number;
  failed: number;
  events: number;
  quarantined: number;
  ms: number;
}

export interface SessionRow {
  id: string;
  agent: string;
  native_id: string;
  project_key: string | null;
  cwd: string | null;
  git_branch: string | null;
  started_at: string | null;
  ended_at: string | null;
  title: string | null;
  sidechain: number;
  source_path: string;
  event_count: number;
  quarantined: number;
}

export interface EventRow {
  session_id: string;
  seq: number;
  ts: string | null;
  kind: string;
  role: string | null;
  text: string | null;
  tool_name: string | null;
  sidechain: number;
}

export interface SearchHit {
  session_id: string;
  agent: string;
  project_key: string | null;
  title: string | null;
  started_at: string | null;
  seq: number;
  ts: string | null;
  kind: string;
  role: string | null;
  tool_name: string | null;
  sidechain: number;
  text: string | null;
  snip: string;
}

export function defaultStoreDir(): string {
  return process.env.UNI_CODE_HOME ?? join(homedir(), '.uni-code');
}

export class Store {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly stmtNeeds: StatementSync;
  private readonly stmtDelEvents: StatementSync;
  private readonly stmtDelFts: StatementSync;
  private readonly stmtUpSession: StatementSync;
  private readonly stmtInsEvent: StatementSync;
  private readonly stmtInsFts: StatementSync;

  constructor(dir: string = defaultStoreDir()) {
    mkdirSync(dir, { recursive: true });
    this.dbPath = join(dir, 'store.db');
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(SCHEMA);
    try {
      chmodSync(this.dbPath, 0o600); // transcripts hold secrets; owner-only
    } catch {
      /* best effort */
    }
    this.db
      .prepare(`INSERT OR REPLACE INTO meta(key, value) VALUES ('spec_version', ?)`)
      .run(String(SPEC_VERSION));

    this.stmtNeeds = this.db.prepare(
      `SELECT source_mtime_ms AS m, source_size AS s FROM sessions WHERE source_path = ?`,
    );
    this.stmtDelEvents = this.db.prepare(`DELETE FROM events WHERE session_id = ?`);
    this.stmtDelFts = this.db.prepare(`DELETE FROM events_fts WHERE session_id = ?`);
    this.stmtUpSession = this.db.prepare(
      `INSERT OR REPLACE INTO sessions
         (id, agent, native_id, project_key, cwd, git_branch, started_at, ended_at,
          title, sidechain, source_path, source_mtime_ms, source_size, event_count, quarantined)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtInsEvent = this.db.prepare(
      `INSERT INTO events (session_id, seq, ts, kind, role, text, tool_name, sidechain, raw)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtInsFts = this.db.prepare(
      `INSERT INTO events_fts (text, session_id, seq) VALUES (?, ?, ?)`,
    );
    this.migrateFtsTransform();
  }

  /** Rebuild the FTS index from events.text when the projection version changes. */
  private migrateFtsTransform(): void {
    const marker = this.db.prepare(`SELECT value FROM meta WHERE key = 'fts_transform'`).get() as
      | { value: string }
      | undefined;
    if (marker?.value === FTS_TRANSFORM) return;
    this.db.exec('BEGIN');
    try {
      this.db.exec(`DELETE FROM events_fts`);
      const rows = this.db
        .prepare(`SELECT session_id, seq, text FROM events WHERE text IS NOT NULL`)
        .all() as Array<{ session_id: string; seq: number; text: string }>;
      for (const r of rows) this.stmtInsFts.run(indexableText(r.text), r.session_id, r.seq);
      this.db
        .prepare(`INSERT OR REPLACE INTO meta(key, value) VALUES ('fts_transform', ?)`)
        .run(FTS_TRANSFORM);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }

  needsIngest(ref: SourceRef): boolean {
    const row = this.stmtNeeds.get(ref.path) as { m: number | null; s: number | null } | undefined;
    return !row || row.m !== ref.mtimeMs || row.s !== ref.size;
  }

  /** Replace one session (and its events) atomically. Idempotent per source file. */
  upsert(parsed: ParsedSession): void {
    const { session: s, events } = parsed;
    this.db.exec('BEGIN');
    try {
      // A session that changed native id across re-parses would leave the old
      // row behind; clear anything previously ingested from this source file.
      const prev = this.db
        .prepare(`SELECT id FROM sessions WHERE source_path = ? AND id <> ?`)
        .all(s.sourcePath, s.id) as Array<{ id: string }>;
      for (const p of prev) {
        this.stmtDelEvents.run(p.id);
        this.stmtDelFts.run(p.id);
        this.db.prepare(`DELETE FROM sessions WHERE id = ?`).run(p.id);
      }
      this.stmtDelEvents.run(s.id);
      this.stmtDelFts.run(s.id);
      this.stmtUpSession.run(
        s.id,
        s.agent,
        s.nativeId,
        s.projectKey,
        s.cwd,
        s.gitBranch,
        s.startedAt,
        s.endedAt,
        s.title,
        s.sidechain ? 1 : 0,
        s.sourcePath,
        s.sourceMtimeMs,
        s.sourceSize,
        events.length,
        s.quarantined,
      );
      for (const e of events) {
        this.stmtInsEvent.run(
          s.id,
          e.seq,
          e.ts,
          e.kind,
          e.role,
          e.text,
          e.toolName,
          e.sidechain ? 1 : 0,
          e.raw,
        );
        if (e.text) this.stmtInsFts.run(indexableText(e.text), s.id, e.seq);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  ingestAll(adapters: Adapter[], opts: { agent?: string } = {}): IngestStats[] {
    const out: IngestStats[] = [];
    for (const adapter of adapters) {
      if (opts.agent && adapter.name !== opts.agent) continue;
      const t0 = Date.now();
      const stats: IngestStats = {
        agent: adapter.name,
        discovered: 0,
        ingested: 0,
        unchanged: 0,
        skipped: 0,
        failed: 0,
        events: 0,
        quarantined: 0,
        ms: 0,
      };
      for (const ref of adapter.discover()) {
        stats.discovered++;
        if (!this.needsIngest(ref)) {
          stats.unchanged++;
          continue;
        }
        try {
          const parsed = adapter.parse(ref);
          if (!parsed) {
            stats.skipped++;
            continue;
          }
          this.upsert(parsed);
          stats.ingested++;
          stats.events += parsed.events.length;
          stats.quarantined += parsed.session.quarantined;
        } catch {
          stats.failed++;
        }
      }
      stats.ms = Date.now() - t0;
      out.push(stats);
    }
    return out;
  }

  listSessions(opts: { limit?: number; project?: string; agent?: string; all?: boolean } = {}): SessionRow[] {
    const limit = opts.limit ?? 20;
    return this.db
      .prepare(
        `SELECT * FROM sessions
         WHERE (? OR sidechain = 0)
           AND (? IS NULL OR project_key LIKE '%' || ? || '%')
           AND (? IS NULL OR agent = ?)
         ORDER BY started_at DESC NULLS LAST
         LIMIT ?`,
      )
      .all(
        opts.all ? 1 : 0,
        opts.project ?? null,
        opts.project ?? null,
        opts.agent ?? null,
        opts.agent ?? null,
        limit,
      ) as unknown as SessionRow[];
  }

  /** Resolve a session by id / native-id prefix. */
  findSessions(prefix: string): SessionRow[] {
    return this.db
      .prepare(
        `SELECT * FROM sessions WHERE id LIKE ? || '%' OR native_id LIKE ? || '%'
         ORDER BY started_at DESC LIMIT 10`,
      )
      .all(prefix, prefix) as unknown as SessionRow[];
  }

  eventsFor(sessionId: string, limit = 0): EventRow[] {
    const sql = `SELECT session_id, seq, ts, kind, role, text, tool_name, sidechain
                 FROM events WHERE session_id = ? ORDER BY seq${limit > 0 ? ' LIMIT ?' : ''}`;
    const stmt = this.db.prepare(sql);
    return (limit > 0 ? stmt.all(sessionId, limit) : stmt.all(sessionId)) as unknown as EventRow[];
  }

  search(
    query: string,
    opts: { limit?: number; project?: string; agent?: string } = {},
  ): SearchHit[] {
    const limit = opts.limit ?? 15;
    const run = (q: string) =>
      this.db
        .prepare(
          `SELECT s.id AS session_id, s.agent, s.project_key, s.title, s.started_at,
                  e.seq, e.ts, e.kind, e.role, e.tool_name, e.sidechain, e.text,
                  snippet(events_fts, 0, '«', '»', ' … ', 14) AS snip
           FROM events_fts
           JOIN sessions s ON s.id = events_fts.session_id
           JOIN events e ON e.session_id = events_fts.session_id AND e.seq = events_fts.seq
           WHERE events_fts MATCH ?
             AND (? IS NULL OR s.project_key LIKE '%' || ? || '%')
             AND (? IS NULL OR s.agent = ?)
           ORDER BY bm25(events_fts)
           LIMIT ?`,
        )
        .all(
          q,
          opts.project ?? null,
          opts.project ?? null,
          opts.agent ?? null,
          opts.agent ?? null,
          limit * 4, // over-fetch, then diversify below
        ) as unknown as SearchHit[];
    let hits: SearchHit[];
    try {
      hits = run(buildMatchQuery(query));
    } catch {
      // FTS5 syntax error (unbalanced quotes, bare operators, …) — retry as a phrase.
      hits = run(`"${indexableText(query).replaceAll('"', '""')}"`);
    }
    if (hasCjk(query)) {
      // FTS snippets would show the bigram projection; excerpt the original text instead.
      const terms = queryTerms(query);
      for (const h of hits) if (h.text) h.snip = excerpt(h.text, terms);
    }
    // Diversify: drop duplicate snippets (repeated title/meta events) and cap
    // hits per session so one chatty session can't crowd out the rest.
    const seen = new Set<string>();
    const perSession = new Map<string, number>();
    const out: SearchHit[] = [];
    for (const h of hits) {
      const key = `${h.session_id} ${h.snip}`;
      const n = perSession.get(h.session_id) ?? 0;
      if (seen.has(key) || n >= 2) continue;
      seen.add(key);
      perSession.set(h.session_id, n + 1);
      out.push(h);
      if (out.length >= limit) break;
    }
    return out;
  }

  statusCounts(): Array<{ agent: string; sessions: number; events: number; quarantined: number }> {
    return this.db
      .prepare(
        `SELECT agent, COUNT(*) AS sessions, SUM(event_count) AS events, SUM(quarantined) AS quarantined
         FROM sessions GROUP BY agent ORDER BY agent`,
      )
      .all() as unknown as Array<{ agent: string; sessions: number; events: number; quarantined: number }>;
  }

  dbSizeBytes(): number {
    try {
      return statSync(this.dbPath).size;
    } catch {
      return 0;
    }
  }
}
