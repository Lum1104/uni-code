/**
 * Canonical data model — see docs/SPEC.md for the normative description.
 *
 * Everything an adapter produces is expressed in these types. The model is
 * deliberately a lossy-but-useful common core: anything an agent records that
 * doesn't fit is preserved verbatim in `CanonicalEvent.raw`.
 */

export type EventKind = 'message' | 'thinking' | 'tool_call' | 'tool_result' | 'compaction' | 'meta';

/** A discovered source file in an agent's native store. */
export interface SourceRef {
  agent: string;
  /** Absolute path to the native source file. */
  path: string;
  mtimeMs: number;
  size: number;
}

export interface CanonicalSession {
  /** Globally unique: `${agent}:${nativeId}`. */
  id: string;
  agent: string;
  /** The agent's own identifier for this session (session uuid, file stem, …). */
  nativeId: string;
  /** Normalized project identity: git root of `cwd` when resolvable, else `cwd`. */
  projectKey: string | null;
  cwd: string | null;
  gitBranch: string | null;
  /** ISO 8601 UTC. */
  startedAt: string | null;
  endedAt: string | null;
  title: string | null;
  /** True for subagent/sidechain transcripts (e.g. Claude Code `agent-*.jsonl`, Codex child threads). */
  sidechain: boolean;
  sourcePath: string;
  sourceMtimeMs: number;
  sourceSize: number;
  /** Count of source lines that could not be parsed (never fatal). */
  quarantined: number;
}

export interface CanonicalEvent {
  /** 0-based position within the session, in source order. */
  seq: number;
  /** ISO 8601 UTC of the source line, when known. */
  ts: string | null;
  kind: EventKind;
  /** user | assistant | system | developer | null */
  role: string | null;
  /** Extracted searchable text (capped, see spec). Null for structural events. */
  text: string | null;
  toolName: string | null;
  sidechain: boolean;
  /**
   * Verbatim source line. Events are block-granular; when one source line
   * yields several events, only the first carries `raw` (the rest are null).
   */
  raw: string | null;
}

export interface ParsedSession {
  session: CanonicalSession;
  events: CanonicalEvent[];
}

/**
 * Adapter contract (docs/SPEC.md §6): read-only over the native store, tolerant by
 * construction — a malformed line increments `quarantined`, an unknown record
 * type becomes a `meta` event with `raw` preserved. parse() must never throw
 * on malformed content, only on I/O failure.
 */
export interface Adapter {
  readonly name: string;
  /** Cheap enumeration of candidate source files (used for incremental ingest). */
  discover(): SourceRef[];
  /** Full parse of one source file. Returns null when the file holds no session (e.g. empty). */
  parse(ref: SourceRef): ParsedSession | null;
}
