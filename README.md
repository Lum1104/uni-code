# uni-code

**One local layer for your coding agents' history, context, and memory.**

You use Claude Code today, Codex tomorrow, maybe Gemini CLI next week. Each one keeps its sessions, context, and memory in a different place, in a different, undocumented format — all on *your* machine, none of it shared. Switching agents means starting from zero: the new agent has never seen the bug you fixed an hour ago in the other one.

uni-code unifies that state into one canonical, local, searchable store — so switching agents stops feeling like switching brains.

```
$ uni search "playwright"
codex        Desktop/atoms        2026-03-29  019d38f3-f  tool_call:web_search
  … site:«playwright».dev passWithNoTests «playwright» config official docs …
claude-code  opensource/Egonex    2026-05-28  7130635f-6  tool_call:Bash
  … npx «playwright» test --project=chromium before pushing the CI fix …
```

One query, every agent — messages, reasoning, shell commands, and tool output alike.

> **Status: experimental.** The core is proven — two production adapters (Claude Code, Codex) ingesting real stores with tolerant parsers — but the surface will change. v1 targets Claude Code + Codex; more agents follow.

## Real-world numbers

Everything below was measured on a real developer machine (MacBook, Apple M4, Node 24) against the author's actual agent history — not synthetic fixtures.

| metric | value |
|---|---|
| agents ingested | 2 (Claude Code, Codex incl. archived sessions) |
| native session files | 759 files, **389 MB** on disk |
| sessions / events after ingest | 758 sessions, **80,930 events** |
| searchable text | **72.2M chars ≈ 18M tokens** |
| raw archive (verbatim source lines) | **348.9M chars ≈ 87M tokens** |
| full first ingest | **~34 s** (~11 MB/s end-to-end) |
| incremental re-ingest (5 changed files) | **< 1 s** |
| warm full-text search | **5–77 ms** per query |
| store size (SQLite + FTS index) | 624 MB |
| unparseable lines quarantined | **0** |

Token counts use the rough 4-chars-per-token heuristic for code-heavy English (Chinese runs denser, so the true number is higher). Put differently: this one laptop was already sitting on **~87M tokens** of agent work history that no single tool could see across.

## Quickstart

Requires Node ≥ 22.5 — uni-code uses the built-in `node:sqlite`, so the CLI has **zero runtime dependencies**.

```sh
npm install && npm run build       # (npm package coming: npm i -g uni-code)
node dist/cli.js status            # what agents are on this machine
node dist/cli.js ingest            # pull native stores into ~/.uni-code/store.db
node dist/cli.js search "that bug" # full-text search across every agent
```

## Commands

| command | what it does | example |
|---|---|---|
| `uni status` | agents found, files discovered, ingested vs pending, store size | `uni status` |
| `uni ingest` | incremental, idempotent pull of native stores; safe to run any time | `uni ingest -a codex` |
| `uni sessions` | unified session list across agents, newest first | `uni sessions -p . -n 30` |
| `uni log <id>` | timeline of one session (messages, thinking, tool calls) by id prefix | `uni log 638fc5cb -n 0` |
| `uni search <q>` | ranked full-text search over messages, thinking, commands, tool output | `uni search "优化 token" -p Egonex` |

Common flags: `-n/--limit` rows, `-p/--project` path filter (`.` = current git root), `-a/--agent`, `--all` to include subagent transcripts.

## How it works

"History, context, memory" is really four problems, each wanting a different strategy:

| plane | examples | strategy |
|---|---|---|
| **sessions / history** | `~/.claude/projects/**.jsonl`, `~/.codex/sessions/**.jsonl` | one-way ingest → canonical store *(shipped)* |
| **memory** | durable facts, preferences, decisions | MCP server over the store, derived from real sessions *(planned)* |
| **handoff** | "continue this in another agent" | generated context bundles *(planned)* |
| **instructions / config** | `CLAUDE.md`, `AGENTS.md`, `.cursor/rules`, MCP configs | single source, projected out *(planned)* |

The architecture is hub-and-spoke: native stores are never written; per-agent adapters map each format into one canonical model; everything downstream consumes the store.

```
~/.claude   ~/.codex   (~/.gemini, ~/.cursor, … later)     native stores — READ-ONLY
     │          │
     └────┬─────┘   one-way ingest adapters (tolerant parsers, fixture-tested)
          ▼
   ~/.uni-code/store.db     SQLite + FTS5 — canonical sessions & events
          │
     ├──► CLI            status · ingest · sessions · log · search
     ├──► MCP server     memory_search · session_recall · handoff_pull   (planned)
     └──► projections    HANDOFF.md bundles, AGENTS.md/CLAUDE.md          (planned)
```

### Design principles

- **Native stores are read-only.** uni-code never writes into an agent's directory.
- **No bidirectional sync.** Translating one agent's session into another's native format is N×N, lossy, and breaks on every release. Write-back is always a *generated artifact* an agent consumes on its own terms.
- **Lossy-but-useful core + raw sidecar.** The canonical model keeps the common core; every source line survives verbatim in a `raw` column, so no mapping decision is irreversible.
- **Tolerant by construction.** Native formats are undocumented and change silently. Malformed lines are quarantined and counted, unknown record types are kept as opaque events — parsing never hard-fails on content.
- **The store is a derived cache.** Delete it and nothing is lost; re-ingest rebuilds it from the native stores.
- **Local-only, no telemetry.** Transcripts contain secrets. The store is `0600` and nothing ever leaves the machine.
- **No daemon.** Incremental ingest on invocation, like `git status`.

### Chinese / CJK search built in

Most embedded full-text engines silently fail on Chinese: the default tokenizer can't segment CJK text, so a word buried in a sentence is unfindable, and trigram indexes can't serve two-character words (部署, 优化, 隔离 — most Chinese dev vocabulary). uni-code indexes every CJK run as overlapping character bigrams and transforms queries symmetrically, giving exact-substring matching for any CJK term of ≥2 characters, in mixed Chinese/English queries too. English/code text is untouched, and the index migrates itself when the scheme changes.

```
$ uni search "隔离机制"
claude-code  opensource/7x24-sourcing-…  2026-07-06  638fc5cb-2  meta
  讨论«隔离机制»的目的和优化方案
```

## Roadmap

1. ~~Canonical store, Claude Code + Codex adapters, unified cross-agent search~~ ✅
2. **`uni handoff [--to <agent>]`** — distill the latest session into a context bundle (goal, decisions, dead ends, diff state, next steps) the next agent picks up. Deterministic extraction first; optional `--distill` that shells out to an installed agent, so uni-code itself needs no API key.
3. **`uni serve` (MCP)** — memory + cross-agent session recall as an MCP server every agent can mount; memories distilled *from* ingested sessions.
4. **More adapters** — Gemini CLI, Cursor, opencode, Copilot CLI. `src/adapters/` is the seam; each adapter ships with a synthetic fixture corpus as contract tests.
5. **Instructions/config projection** — one source of truth → `AGENTS.md`, `CLAUDE.md`, `.cursor/rules`, MCP server lists.

## Development

```sh
npm run dev -- status    # run from source (tsx)
npm test                 # vitest — adapter + store contract tests over fixtures
npm run build            # tsc → dist/
```

Fixtures in `tests/fixtures/` are **synthetic** — never commit real transcripts.
