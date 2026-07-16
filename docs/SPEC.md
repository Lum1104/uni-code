# uni-code Canonical Session Model — v0 (draft)

This document specifies the canonical, agent-neutral representation of coding-agent sessions that uni-code stores and that adapters produce. It is the normative reference; `src/model.ts` mirrors it in code.

**Status: v0, draft.** Validated against two production adapters (Claude Code, OpenAI Codex CLI) over ~760 real session files. Everything here may change until v1.

## 1. Purpose

Every coding agent persists sessions on the user's machine in a different, undocumented, silently-changing format. This spec defines one common core those formats map into, so that history, search, memory, and handoff can work across agents. It is deliberately **lossy-but-useful**: what doesn't fit is preserved verbatim (§5.3), never discarded by the model itself.

## 2. Terminology

- **Agent** — a coding assistant with a native on-disk store (`claude-code`, `codex`, …). Agent names are lowercase kebab-case and globally unique within uni-code.
- **Native store** — the agent-owned files (e.g. `~/.claude/projects/**.jsonl`, `~/.codex/sessions/**.jsonl`). uni-code treats these as **read-only, always**.
- **Session** — one conversation stream, usually one native file.
- **Event** — the atomic unit of a session: a message, a thought, a tool call, a tool result, or agent bookkeeping.
- **Project** — the working context a session ran in, identified by `project_key` (§4.2).

## 3. Canonical model

### 3.1 Session

| field | type | semantics |
|---|---|---|
| `id` | text, PK | `{agent}:{native_id}` (§4.1) |
| `agent` | text | agent name |
| `native_id` | text | the agent's own session identifier (session uuid, file stem, …) |
| `project_key` | text? | normalized project identity (§4.2) |
| `cwd` | text? | working directory as recorded by the agent |
| `git_branch` | text? | branch as recorded by the agent |
| `started_at` | text? | ISO 8601 UTC (§4.3) |
| `ended_at` | text? | ISO 8601 UTC; timestamp of the last event |
| `title` | text? | best available human label (agent-provided title, else first user prompt, truncated) |
| `sidechain` | int (0/1) | 1 for subagent/child transcripts (Claude Code `agent-*.jsonl`, Codex child threads) |
| `source_path` | text | absolute path of the native file |
| `source_mtime_ms` | real | ingest fingerprint (§6.4) |
| `source_size` | int | ingest fingerprint (§6.4) |
| `event_count` | int | derived |
| `quarantined` | int | count of unparseable source lines (§6.2) |

### 3.2 Event

| field | type | semantics |
|---|---|---|
| `session_id` | text | FK → session |
| `seq` | int | 0-based source order within the session; `(session_id, seq)` is the PK |
| `ts` | text? | ISO 8601 UTC of the source line, when known |
| `kind` | text | `message` \| `thinking` \| `tool_call` \| `tool_result` \| `meta` (§5.1) |
| `role` | text? | `user` \| `assistant` \| `system` \| `developer` \| null |
| `text` | text? | extracted searchable text, capped at 20 000 chars (§5.4) |
| `tool_name` | text? | for `tool_call`: the tool's native name |
| `sidechain` | int (0/1) | event-level flag (an agent may inline sidechain turns in a main session) |
| `raw` | text? | verbatim source line (§5.3) |

## 4. Identity & normalization

### 4.1 Session identity

`id = "{agent}:{native_id}"`. `native_id` prefers the identifier the agent itself records (Codex `session_meta.payload.id`), falling back to the source file stem (Claude Code). Ids must be stable across re-ingests of an unchanged file.

### 4.2 Project identity

Agents record project context incompatibly (flattened absolute paths, SHA-256 hashes, opaque numeric ids). The canonical rule:

> `project_key` = the **git repository root** containing the session's `cwd`, resolved by walking up the directory tree at ingest time; if no repository is found or the path no longer exists, `project_key = cwd` (absolute, normalized).

This single rule is what re-unifies the same project across agents.

### 4.3 Timestamps

All timestamps are ISO 8601 UTC with milliseconds (`2026-01-05T10:00:01.000Z`). Adapters normalize native forms (ISO with offset, epoch seconds/milliseconds). Missing timestamps are null, never invented.

## 5. Event semantics

### 5.1 Kind taxonomy

- `message` — natural-language content addressed between user and agent.
- `thinking` — agent reasoning not addressed to the user (Claude thinking blocks, Codex reasoning summaries).
- `tool_call` — the agent invoking a tool; `tool_name` set; `text` = the arguments (searchable: commands, paths).
- `tool_result` — output returned to the agent.
- `compaction` — a context-compaction point. `text` carries the agent's own compaction summary when it is recoverable in plaintext (Claude Code), else null (Codex encrypts its summaries; the marker still anchors the live window). Events after the last `compaction` are the session's *effective context*.
- `meta` — everything else (session metadata, snapshots, titles, unknown record types).

### 5.2 Granularity

Events are **block-granular**: one native record that contains several content blocks (e.g. a Claude assistant line with thinking + text + tool_use) yields one event per block, in block order. Codex records are already block-granular.

### 5.3 Raw sidecar

The verbatim source line is preserved in `raw` on the **first** event derived from that line (subsequent events from the same line carry `raw = null`). No adapter mapping decision is irreversible: consumers can always re-derive from raw.

### 5.4 Text extraction

`text` is a plain-text projection for search: message/thinking text, stringified tool arguments, tool output text. Capped at 20 000 characters per event. Structural events carry `text = null`.

### 5.5 CJK indexing (`cjk-bigram-v1`)

Separator-based FTS tokenizers cannot segment CJK scripts. The FTS projection therefore replaces every contiguous CJK run (Han, Hiragana, Katakana, Hangul) with its **overlapping character bigrams** (`隔离机制` → `隔离 离机 机制`), leaving non-CJK text byte-identical; query strings are transformed symmetrically (a CJK run becomes an adjacent-bigram phrase). This yields exact-substring semantics for CJK terms of ≥2 characters — including the two-character words a trigram index cannot serve. Single-character CJK terms are approximated with a bigram prefix query. Snippets for CJK queries are excerpted from the original `events.text`, never from the projection.

## 6. Adapter contract

An adapter is read-only over one agent's native store and implements:

```ts
discover(): SourceRef[]                      // cheap enumeration: path, mtimeMs, size
parse(ref: SourceRef): ParsedSession | null  // full parse; null = not a session
```

### 6.1 Tolerance rules (normative)

1. A malformed line increments `quarantined` and is dropped. **Parsing never fails a file because of a bad line.**
2. An unknown record type becomes a `meta` event with `raw` preserved.
3. Unknown fields on known record types are ignored (they live on in `raw`).
4. `parse` may throw only on I/O failure; ingest treats that as a per-file failure and continues.

### 6.2 Quarantine vs. skip

*Quarantined* = could not be parsed (counted, visible in `uni status`). *Skipped* = parsed and deliberately not ingested. Every skip must be documented:

| adapter | skipped | reason |
|---|---|---|
| claude-code | `journal.jsonl` files | workflow bookkeeping, not conversation |
| codex | `event_msg` records | duplicate `response_item` content (`agent_message`, `user_message`) or telemetry (`token_count`) |

### 6.3 Reference mappings (v0)

- **claude-code** (`~/.claude/projects/<flattened-cwd>/*.jsonl`): `user`/`assistant` lines → block-granular events, except lines with `isCompactSummary: true` → one `compaction` event carrying the plaintext summary; `system` with `subtype: "compact_boundary"` → `compaction` (marker; `compactMetadata` survives in raw), other `system` → `meta`; `summary`/`ai-title` (`aiTitle` field) → `meta` + session title; `agent-*.jsonl` → `sidechain = 1`; all other line types → `meta`.
- **codex** (`~/.codex/{sessions,archived_sessions}/YYYY/MM/DD/rollout-*.jsonl`, envelope `{timestamp, type, payload}`): rollout files are self-contained replays, so discovery groups files by the session id embedded in the filename and keeps only the newest per group, with a fingerprint spanning the whole group (a resumed session on older CLIs writes a second file with the same id; per-file refs would fight over the session row on every ingest). `session_meta` → session fields (`payload.id`, `cwd`, `git.branch`), **first meta wins** — a forked rollout replays its parent's `session_meta` later in the file, and honoring it would make the fork masquerade as the parent; sidechain when `parent_thread_id` is set top-level (older) **or** the parent link is nested under `source.subagent.thread_spawn` (current CLIs); `forked_from_id` (modern resume/fork lineage — the fork replays history under a *new* id) survives in raw pending a `parent_session_id` field. `response_item` by `payload.type`: `message` → `message`, `reasoning` → `thinking`, `function_call`/`custom_tool_call`/`web_search_call` → `tool_call`, `*_output` → `tool_result`; `compacted` → `compaction` (text = `payload.message` when non-empty; `payload.replacement_history` — whose summary item is encrypted — survives in raw); `turn_context`/unknown → `meta`.

### 6.4 Incremental ingest

The fingerprint is `(source_path, mtime_ms, size)`. On mismatch the whole file is re-parsed and the session replaced atomically (native session files are append-mostly; whole-file replace keeps ingest idempotent and simple).

## 7. Storage encoding

Reference store: a single SQLite database, `$UNI_CODE_HOME/store.db` (default `~/.uni-code/`), WAL mode, file permissions `0600`, with the tables of §3 plus `meta(key, value)` carrying `spec_version` and `fts_transform`, and an FTS5 index (`porter unicode61`) over the §5.5 projection of event text. When `fts_transform` differs from the implementation's projection version, the FTS index is rebuilt in place from `events.text` on open (self-healing migration). The store is a **derived cache**: deleting it loses nothing — native stores remain the source of truth; re-ingest rebuilds it.

## 8. Privacy invariants (normative)

1. Native stores are opened read-only; uni-code never writes into an agent's directory.
2. Everything is local. No network calls, no telemetry, ever.
3. The store inherits the sensitivity of transcripts (secrets, keys): owner-only permissions, and exports must never default into version-controlled paths.

## 9. Versioning

`spec_version` (integer) is stored in the DB and bumped on breaking model changes; migration is re-ingest from native stores (cheap, since the store is a derived cache). Adapters are versioned with the package and maintain fixture corpora (`tests/fixtures/`) as contract tests; native-format drift must be absorbed by tolerance rules (§6.1) rather than hard failures.

## 10. Open questions

- ~~**Multi-file sessions**~~ *resolved*: same-id rollout files are grouped at discovery, newest file wins (rollouts are self-contained replays), and the group-wide fingerprint keeps ingest idempotent (§6.3). Still open: fork lineage — modern Codex resume writes a *new* id with `forked_from_id`; a `parent_session_id` field linking fork/subagent chains across agents is planned.
- **Single-character CJK queries** are prefix approximations under the §5.5 bigram projection (they match runs *starting* with that character); exact 1-char recall would need unigram co-indexing.
- **Parent/child links**: sidechain sessions know their parent (Claude Code `sessionId` in lines; Codex `parent_thread_id`) — a `parent_session_id` field is planned once semantics are validated across agents.
- **Encrypted compaction summaries**: Codex stores its compaction summary as `encrypted_content` inside `compacted.payload.replacement_history` — unrecoverable by design. Cross-agent resume therefore reconstructs the pre-compaction context from preserved plaintext user prompts for Codex sessions, while Claude Code summaries (plaintext, `isCompactSummary`) are reused verbatim.
- **Native retention vs. derived cache**: agents prune their own native stores over time (observed 2026-07-16: ~90 Claude Code session files deleted between two ingests). uni-code currently keeps previously-ingested sessions whose source files have disappeared, so the store can remember more than the agents do — but that qualifies §7's "derived cache" framing: a rebuild from the natives cannot recover pruned sessions. Candidates for v1: an explicit `uni archive` export, a `retained` flag on sessions whose source vanished, or GC-on-ingest with opt-out.
- **Memory & handoff planes**: `memories` and handoff bundles are part of the uni-code architecture but intentionally out of scope for spec v0.
