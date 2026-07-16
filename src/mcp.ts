/**
 * MCP server over stdio — hand-rolled JSON-RPC 2.0 (newline-delimited JSON),
 * zero runtime dependencies. This is what turns uni-code from a CLI you run
 * into a plugin your agents query: Claude Code, Codex, Cursor, and any other
 * MCP client can search and read every local session from every agent.
 *
 * stdout carries protocol messages only; diagnostics go to stderr.
 */
import { createInterface } from 'node:readline';
import { defaultAdapters } from './adapters/index.js';
import { buildHandoff, buildResume } from './handoff.js';
import type { Adapter } from './model.js';
import { Store, type EventRow, type SearchHit, type SessionRow } from './store.js';
import { oneLine, projectKeyFor, truncate } from './util.js';

const SERVER_VERSION = '0.3.1';
const LATEST_PROTOCOL = '2025-06-18';
const KNOWN_PROTOCOLS = new Set(['2024-11-05', '2025-03-26', LATEST_PROTOCOL]);

/** Total character budget per tool result, so one huge session can't flood the caller's context. */
const RESULT_CAP = 60_000;
/** Per-event text budget inside read_session output. */
const EVENT_CAP = 1_200;

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const TOOLS: ToolDef[] = [
  {
    name: 'search_history',
    description:
      "Full-text search across ALL of the user's local coding-agent sessions — every Claude Code and Codex conversation on this machine: messages, agent reasoning, shell commands, and tool output. Use it whenever the user refers to past work or another agent's session ('how did we fix X', 'what was that command', 'the Codex session from last week'). Multiple words are AND-ed; use \"double quotes\" for an exact phrase; Chinese/Japanese/Korean queries work. Returns ranked snippets with session ids — follow up with read_session for full context.",
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search terms (code identifiers, error strings, natural language, CJK all fine).',
        },
        project: {
          type: 'string',
          description: "Only sessions whose project path contains this substring. Pass '.' for the current project.",
        },
        agent: {
          type: 'string',
          enum: ['claude-code', 'codex'],
          description: 'Only sessions from this agent.',
        },
        limit: { type: 'integer', minimum: 1, maximum: 25, description: 'Max hits (default 8).' },
      },
      required: ['query'],
    },
  },
  {
    name: 'list_sessions',
    description:
      "List the user's recent coding-agent sessions across Claude Code and Codex, newest first, with ids, projects, sizes, and titles. Use it to see what the user worked on recently, or to locate a session to read when you don't have a search term.",
    inputSchema: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description: "Only sessions whose project path contains this substring. Pass '.' for the current project.",
        },
        agent: {
          type: 'string',
          enum: ['claude-code', 'codex'],
          description: 'Only sessions from this agent.',
        },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Max sessions (default 15).' },
      },
    },
  },
  {
    name: 'read_session',
    description:
      "Read one past session's timeline — messages, reasoning, tool calls, and results — given a session id (or unique id prefix) from search_history or list_sessions. By default returns the LAST events, where conclusions and outcomes live; set from_start=true to read the beginning (the goal and setup).",
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Session id or unique id prefix.' },
        limit: { type: 'integer', minimum: 1, maximum: 400, description: 'Max events to return (default 40).' },
        from_start: {
          type: 'boolean',
          description: 'Return the first events instead of the last ones (default false).',
        },
      },
      required: ['id'],
    },
  },
  {
    name: 'get_handoff',
    description:
      "A one-page briefing from the user's most recent coding-agent session (any agent): goal, later asks, where it ended, files touched, commands run (with failures), errors seen. Use it to get ORIENTED on earlier work; for genuinely continuing a session in depth, use resume_session instead. Prefer project='.' to scope to the current project. If the bundle looks like this very conversation, pass the other agent's name or an explicit session id.",
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'Session id or unique id prefix (from search_history/list_sessions). Default: the latest session.',
        },
        project: {
          type: 'string',
          description: "Only sessions whose project path contains this substring. Pass '.' for the current project (recommended).",
        },
        agent: {
          type: 'string',
          enum: ['claude-code', 'codex'],
          description: "Only sessions from this agent — e.g. the agent the user said they were using before.",
        },
      },
    },
  },
  {
    name: 'resume_session',
    description:
      "Reconstruct a session's EFFECTIVE CONTEXT to genuinely continue it — a cross-agent resume. Returns the source agent's own compaction summary verbatim (when recoverable) plus a verbatim transcript of everything after the last compaction: exactly what a native resume would reload, made agent-neutral. Larger than get_handoff — use when the user wants to RESUME earlier work ('resume the Claude Code session', 'continue exactly where I left off'), not just get oriented. If the result is this very conversation, pass the other agent's name or an explicit session id.",
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'Session id or unique id prefix (from search_history/list_sessions). Default: the latest session.',
        },
        project: {
          type: 'string',
          description: "Only sessions whose project path contains this substring. Pass '.' for the current project (recommended).",
        },
        agent: {
          type: 'string',
          enum: ['claude-code', 'codex'],
          description: 'Only sessions from this agent.',
        },
      },
    },
  },
];

/* ---------- plain-text formatting (no ANSI — this is agent-facing) ---------- */

function fmtDate(iso: string | null): string {
  return iso ? `${iso.slice(0, 10)} ${iso.slice(11, 16)}` : 'unknown-date';
}

function projTail(p: string | null): string {
  if (!p) return 'unknown-project';
  const parts = p.split('/').filter(Boolean);
  const tail = parts.slice(-2).join('/');
  return tail.length ? tail : p;
}

function shortId(id: string): string {
  const native = id.slice(id.indexOf(':') + 1);
  return native.length > 10 ? native.slice(0, 10) : native;
}

function eventLabel(e: { kind: string; role: string | null; tool_name: string | null }): string {
  if (e.tool_name) return `${e.kind}(${e.tool_name})`;
  if (e.role) return `${e.kind}/${e.role}`;
  return e.kind;
}

function hitLines(h: SearchHit, n: number): string[] {
  const what = h.tool_name ? `${h.kind}:${h.tool_name}` : h.role ? `${h.kind}:${h.role}` : h.kind;
  const lines = [
    `${n}. [${h.agent}] id=${shortId(h.session_id)} · ${fmtDate(h.started_at)} · ${projTail(h.project_key)} · ${what}${h.sidechain ? ' · subagent' : ''}`,
    `   ${truncate(h.snip, 400)}`,
  ];
  if (h.title) lines.push(`   session: ${truncate(h.title, 100)}`);
  return lines;
}

function sessionLine(s: SessionRow): string {
  return `${fmtDate(s.started_at)} · [${s.agent}] id=${shortId(s.id)} · ${s.event_count} events · ${projTail(s.project_key)} — ${truncate(s.title ?? 'untitled', 100)}`;
}

function eventLine(e: EventRow): string {
  const ts = e.ts ? e.ts.slice(11, 19) : '--:--:--';
  const text = e.text ? truncate(oneLine(e.text), EVENT_CAP) : '(no text)';
  return `#${String(e.seq).padStart(4, '0')} ${ts} ${eventLabel(e)}: ${text}`;
}

/** Trim a line list to the character budget, keeping the head or the tail. */
function capLines(lines: string[], keep: 'head' | 'tail', cap = RESULT_CAP): string[] {
  const size = (ls: string[]) => ls.reduce((n, l) => n + l.length + 1, 0);
  if (size(lines) <= cap) return lines;
  const out = [...lines];
  let dropped = 0;
  while (out.length > 1 && size(out) > cap) {
    if (keep === 'tail') out.shift();
    else out.pop();
    dropped++;
  }
  if (keep === 'tail') out.unshift(`… ${dropped} lines trimmed to fit`);
  else out.push(`… ${dropped} lines trimmed to fit`);
  return out;
}

/* ---------- the protocol handler (pure: message in, message out) ---------- */

type RpcId = string | number;

function rpcError(id: RpcId | null, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function int(v: unknown, def: number, min: number, max: number): number {
  const n = typeof v === 'number' ? Math.trunc(v) : def;
  return Math.min(max, Math.max(min, n));
}

export class McpHandler {
  constructor(
    private readonly getStore: () => Store,
    private readonly adapters: Adapter[] = defaultAdapters(),
  ) {}

  /** Handle one decoded JSON-RPC message; returns the response, or null for notifications. */
  handle(raw: unknown): Record<string, unknown> | null {
    const msg = (raw ?? {}) as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
    const hasId = typeof msg.id === 'string' || typeof msg.id === 'number';
    if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return hasId ? rpcError(msg.id as RpcId, -32600, 'invalid request') : null;
    }
    if (!hasId) return null; // notification (initialized, cancelled, …) — nothing to send back
    const id = msg.id as RpcId;
    try {
      const result = this.dispatch(msg.method, (msg.params ?? {}) as Record<string, unknown>);
      if (result === undefined) return rpcError(id, -32601, `method not found: ${msg.method}`);
      return { jsonrpc: '2.0', id, result };
    } catch (err) {
      if (err instanceof RpcError) return rpcError(id, err.code, err.message);
      return rpcError(id, -32603, err instanceof Error ? err.message : String(err));
    }
  }

  private dispatch(method: string, params: Record<string, unknown>): unknown {
    switch (method) {
      case 'initialize': {
        const v = str(params.protocolVersion);
        return {
          protocolVersion: v && KNOWN_PROTOCOLS.has(v) ? v : LATEST_PROTOCOL,
          capabilities: { tools: { listChanged: false } },
          serverInfo: {
            name: 'uni-code',
            title: 'uni-code — every coding agent’s sessions, shared',
            version: SERVER_VERSION,
          },
          instructions:
            "uni-code indexes the user's local Claude Code and Codex session history (read-only, fully local). When the user refers to past work, another agent, or an earlier fix/decision: search_history first, then read_session on the best hit.",
        };
      }
      case 'ping':
        return {};
      case 'tools/list':
        return { tools: TOOLS };
      case 'tools/call': {
        const name = str(params.name);
        const args = (params.arguments ?? {}) as Record<string, unknown>;
        const text = this.callTool(name, args);
        return { content: [{ type: 'text', text: text.text }], isError: text.isError ?? false };
      }
      default:
        return undefined;
    }
  }

  private callTool(name: string | undefined, args: Record<string, unknown>): { text: string; isError?: boolean } {
    switch (name) {
      case 'search_history':
        return this.toolSearch(args);
      case 'list_sessions':
        return this.toolSessions(args);
      case 'read_session':
        return this.toolRead(args);
      case 'get_handoff':
        return this.toolBundle(buildHandoff, args);
      case 'resume_session':
        return this.toolBundle(buildResume, args);
      default:
        throw new RpcError(-32602, `unknown tool: ${name ?? '(none)'}`);
    }
  }

  /** Incremental re-ingest before answering — the no-daemon freshness model (unchanged files are a stat + one SELECT each). */
  private refresh(): void {
    try {
      this.getStore().ingestAll(this.adapters);
    } catch (err) {
      process.stderr.write(`uni-code mcp: refresh failed: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }

  private resolveProject(p: string | undefined): string | undefined {
    if (p === '.') return projectKeyFor(process.cwd()) ?? undefined;
    return p;
  }

  private toolSearch(args: Record<string, unknown>): { text: string; isError?: boolean } {
    const query = str(args.query);
    if (!query) throw new RpcError(-32602, 'search_history: "query" is required');
    this.refresh();
    const store = this.getStore();
    const opts = {
      limit: int(args.limit, 8, 1, 25),
      project: this.resolveProject(str(args.project)),
      agent: str(args.agent),
    };
    const hits = store.search(query, opts);
    if (hits.length === 0) {
      const sessions = store.statusCounts().reduce((n, c) => n + c.sessions, 0);
      return {
        text: `No matches for "${query}" (searched ${sessions} sessions). Try fewer or different words, a code identifier, or drop the project/agent filter.`,
      };
    }
    const lines = [`${hits.length} hits for "${query}". Use read_session with an id for full context.`, ''];
    hits.forEach((h, i) => lines.push(...hitLines(h, i + 1)));
    return { text: capLines(lines, 'head').join('\n') };
  }

  private toolSessions(args: Record<string, unknown>): { text: string; isError?: boolean } {
    this.refresh();
    const store = this.getStore();
    const rows = store.listSessions({
      limit: int(args.limit, 15, 1, 50),
      project: this.resolveProject(str(args.project)),
      agent: str(args.agent),
    });
    if (rows.length === 0) return { text: 'No sessions found. Drop the project/agent filter, or the native stores may be empty.' };
    const lines = [`${rows.length} most recent sessions (newest first). Use read_session with an id to read one.`, ''];
    for (const r of rows) lines.push(sessionLine(r));
    return { text: capLines(lines, 'head').join('\n') };
  }

  private toolBundle(
    build: typeof buildHandoff,
    args: Record<string, unknown>,
  ): { text: string; isError?: boolean } {
    this.refresh(); // the session being continued is usually the freshest one
    try {
      const { markdown } = build(this.getStore(), {
        id: str(args.id),
        project: this.resolveProject(str(args.project)),
        agent: str(args.agent),
      });
      return { text: capLines(markdown.split('\n'), 'head').join('\n') };
    } catch (err) {
      return { text: err instanceof Error ? err.message : String(err), isError: true };
    }
  }

  private toolRead(args: Record<string, unknown>): { text: string; isError?: boolean } {
    const id = str(args.id);
    if (!id) throw new RpcError(-32602, 'read_session: "id" is required');
    const limit = int(args.limit, 40, 1, 400);
    const fromStart = args.from_start === true;
    const store = this.getStore();
    const matches = store.findSessions(id);
    if (matches.length === 0) {
      return { text: `No session matches "${id}". Get ids from search_history or list_sessions.`, isError: true };
    }
    if (matches.length > 1) {
      const lines = [`${matches.length} sessions match "${id}" — pass a longer prefix:`, ''];
      for (const m of matches) lines.push(sessionLine(m));
      return { text: lines.join('\n') };
    }
    const s = matches[0]!;
    const events = store.eventsFor(s.id, 0);
    const slice = fromStart ? events.slice(0, limit) : events.slice(-limit);
    const first = slice[0];
    const last = slice[slice.length - 1];
    const range = first && last ? `events #${first.seq}–#${last.seq} of ${events.length}` : 'no events';
    const hint =
      !fromStart && events.length > slice.length
        ? ' (tail — pass from_start=true for the goal/setup)'
        : fromStart && events.length > slice.length
          ? ' (head — omit from_start for the outcome)'
          : '';
    const lines = [
      `[${s.agent}] ${s.id.slice(s.id.indexOf(':') + 1)} · ${projTail(s.project_key)} · ${fmtDate(s.started_at)} → ${fmtDate(s.ended_at)}`,
      `title: ${s.title ?? 'untitled'}`,
      `showing ${range}${hint}`,
      '',
      ...slice.map(eventLine),
    ];
    return { text: capLines(lines, fromStart ? 'head' : 'tail').join('\n') };
  }
}

/* ---------- stdio transport ---------- */

/** Serve MCP over stdio until the client closes stdin. */
export function serveMcp(): Promise<void> {
  let store: Store | null = null; // lazy: keeps initialize instant even when a migration is pending
  const handler = new McpHandler(() => (store ??= new Store()));
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  return new Promise((resolve) => {
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: unknown;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        process.stdout.write(`${JSON.stringify(rpcError(null, -32700, 'parse error'))}\n`);
        return;
      }
      const res = handler.handle(msg);
      if (res) process.stdout.write(`${JSON.stringify(res)}\n`);
    });
    rl.on('close', () => {
      store?.close();
      resolve();
    });
  });
}
