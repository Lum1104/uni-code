import { parseArgs } from 'node:util';
import { defaultAdapters } from './adapters/index.js';
import { buildHandoff, buildResume } from './handoff.js';
import type { SessionRow } from './store.js';
import { Store, defaultStoreDir } from './store.js';
import { projectKeyFor, truncate } from './util.js';

const tty = process.stdout.isTTY === true;
const bold = (s: string) => (tty ? `\x1b[1m${s}\x1b[0m` : s);
const dim = (s: string) => (tty ? `\x1b[2m${s}\x1b[0m` : s);
const cyan = (s: string) => (tty ? `\x1b[36m${s}\x1b[0m` : s);
const yellow = (s: string) => (tty ? `\x1b[33m${s}\x1b[0m` : s);

const HELP = `${bold('uni')} — one layer for your coding agents' history, context, and memory.

Usage:
  uni mcp                           Serve history to your agents over MCP (stdio)
  uni status                        What agents are on this machine, what's ingested
  uni ingest [-a <agent>]           Pull native session stores into the uni-code store
  uni sessions [-n N] [-p P] [--all]  Unified session list across agents
  uni log <id-prefix> [-n N]        Timeline of one session
  uni search <query> [-n N] [-p P] [-a A]  Full-text search across every agent
  uni handoff [id-prefix] [-p P] [-a A]  One-page briefing from a session (default: latest) for the next agent
  uni resume [id-prefix] [-p P] [-a A]   Full effective context (compact summary + live window) — cross-agent resume

Register with an agent (uses each agent's own CLI — uni-code never edits agent config):
  claude mcp add uni-code -- npx -y @yuxianglin/uni-code mcp
  codex mcp add uni-code -- npx -y @yuxianglin/uni-code mcp

Options:
  -n, --limit <N>     Max rows (sessions: 20, search: 15, log: 40; 0 = no limit)
  -p, --project <P>   Filter by project path substring; "." = current git root
  -a, --agent <A>     Filter by agent (claude-code | codex)
      --all           Include subagent/sidechain sessions in listings
  -h, --help          This help

Store: ${defaultStoreDir()}  (override with UNI_CODE_HOME)
`;

function fmtTs(iso: string | null): string {
  if (!iso) return '····-··-·· ··:··';
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function projTail(p: string | null, width = 26): string {
  if (!p) return '—';
  const parts = p.split('/').filter(Boolean);
  const tail = parts.slice(-2).join('/');
  return truncate(tail.length ? tail : p, width);
}

function shortId(id: string): string {
  const native = id.slice(id.indexOf(':') + 1);
  return native.length > 10 ? native.slice(0, 10) : native;
}

function humanBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(1)} ${units[i]}`;
}

function pad(s: string, n: number): string {
  // eslint-disable-next-line no-control-regex
  const visible = s.replace(/\x1b\[[0-9;]*m/g, '');
  return s + ' '.repeat(Math.max(0, n - visible.length));
}

function resolveProject(p: string | undefined): string | undefined {
  if (p === '.') return projectKeyFor(process.cwd()) ?? undefined;
  return p;
}

export async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      limit: { type: 'string', short: 'n' },
      project: { type: 'string', short: 'p' },
      agent: { type: 'string', short: 'a' },
      all: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  const cmd = positionals[0];
  if (values.help || !cmd) {
    process.stdout.write(HELP);
    return;
  }
  const limit = values.limit != null ? Number.parseInt(values.limit, 10) : undefined;
  const project = resolveProject(values.project);
  const agent = values.agent;

  switch (cmd) {
    case 'mcp': {
      const { serveMcp } = await import('./mcp.js');
      return serveMcp();
    }
    case 'status':
      return cmdStatus();
    case 'ingest':
      return cmdIngest(agent);
    case 'sessions':
      return cmdSessions({ limit, project, agent, all: values.all });
    case 'log':
      return cmdLog(positionals[1], limit);
    case 'search':
      return cmdSearch(positionals.slice(1).join(' '), { limit, project, agent });
    case 'handoff':
      return cmdBundle(buildHandoff, positionals[1], { project, agent });
    case 'resume':
      return cmdBundle(buildResume, positionals[1], { project, agent });
    default:
      process.stdout.write(HELP);
      throw new Error(`unknown command: ${cmd}`);
  }
}

function cmdStatus(): void {
  const store = new Store();
  const counts = new Map(store.statusCounts().map((c) => [c.agent, c]));
  console.log(bold('agent          discovered  ingested  pending   events  quarantined'));
  for (const adapter of defaultAdapters()) {
    const refs = adapter.discover();
    const pending = refs.filter((r) => store.needsIngest(r)).length;
    const c = counts.get(adapter.name);
    console.log(
      pad(cyan(adapter.name), 15) +
        pad(String(refs.length), 12) +
        pad(String(c?.sessions ?? 0), 10) +
        pad(pending > 0 ? yellow(String(pending)) : '0', 10) +
        pad(String(c?.events ?? 0), 9) +
        String(c?.quarantined ?? 0),
    );
  }
  console.log(dim(`\nstore: ${store.dbPath} (${humanBytes(store.dbSizeBytes())})`));
  if ([...counts.values()].length === 0) console.log(dim(`run ${bold('uni ingest')} to populate the store`));
  store.close();
}

function cmdIngest(agent?: string): void {
  const store = new Store();
  const stats = store.ingestAll(defaultAdapters(), { agent });
  for (const s of stats) {
    const parts = [
      `${s.ingested} ingested`,
      `${s.unchanged} unchanged`,
      s.skipped ? `${s.skipped} empty` : null,
      s.failed ? yellow(`${s.failed} failed`) : null,
      `${s.events} events`,
      s.quarantined ? `${s.quarantined} quarantined lines` : null,
    ].filter(Boolean);
    console.log(`${cyan(pad(s.agent, 12))} ${s.discovered} files → ${parts.join(', ')} ${dim(`(${(s.ms / 1000).toFixed(1)}s)`)}`);
  }
  console.log(dim(`store: ${store.dbPath} (${humanBytes(store.dbSizeBytes())})`));
  store.close();
}

function cmdSessions(opts: { limit?: number; project?: string; agent?: string; all?: boolean }): void {
  const store = new Store();
  const rows = store.listSessions(opts);
  if (rows.length === 0) {
    console.log(dim('no sessions — run `uni ingest` first'));
    store.close();
    return;
  }
  console.log(bold('started           agent        project                     ev    id          title'));
  for (const r of rows) {
    console.log(
      `${dim(fmtTs(r.started_at))}  ${pad(cyan(r.agent), 13)}${pad(projTail(r.project_key), 28)}${pad(String(r.event_count), 6)}${pad(shortId(r.id), 12)}${truncate(r.title ?? '—', 48)}${r.sidechain ? dim(' [sub]') : ''}`,
    );
  }
  store.close();
}

function describeSession(r: SessionRow): string {
  return `${cyan(r.agent)} ${shortId(r.id)} ${dim(fmtTs(r.started_at))} ${projTail(r.project_key)} — ${truncate(r.title ?? '', 60)}`;
}

function cmdLog(prefix: string | undefined, limit?: number): void {
  if (!prefix) throw new Error('usage: uni log <session-id-prefix>');
  const store = new Store();
  const matches = store.findSessions(prefix);
  if (matches.length === 0) throw new Error(`no session matches "${prefix}"`);
  if (matches.length > 1) {
    console.log(`${matches.length} sessions match — be more specific:`);
    for (const m of matches) console.log(`  ${describeSession(m)}`);
    store.close();
    return;
  }
  const s = matches[0]!;
  console.log(describeSession(s));
  console.log(dim(`source: ${s.source_path}`));
  console.log(dim(`cwd: ${s.cwd ?? '—'}  branch: ${s.git_branch ?? '—'}  events: ${s.event_count}  quarantined: ${s.quarantined}\n`));
  const events = store.eventsFor(s.id, limit ?? 40);
  for (const e of events) {
    const head = `${dim(String(e.seq).padStart(5))} ${dim(e.ts ? e.ts.slice(11, 19) : '        ')} ${pad(e.kind, 12)}${pad(e.role ?? '', 10)}${e.tool_name ? bold(pad(e.tool_name, 16)) : pad('', 16)}`;
    console.log(`${head}${e.text ? truncate(e.text, 110) : dim('·')}${e.sidechain ? dim(' [sub]') : ''}`);
  }
  if ((limit ?? 40) > 0 && s.event_count > events.length) {
    console.log(dim(`… ${s.event_count - events.length} more (use -n 0 for all)`));
  }
  store.close();
}

function cmdBundle(
  build: typeof buildHandoff,
  id: string | undefined,
  opts: { project?: string; agent?: string },
): void {
  const store = new Store();
  store.ingestAll(defaultAdapters()); // the latest session is usually the one being continued — stay fresh
  try {
    const { markdown } = build(store, { id, ...opts });
    process.stdout.write(`${markdown}\n`);
  } finally {
    store.close();
  }
}

function cmdSearch(query: string, opts: { limit?: number; project?: string; agent?: string }): void {
  if (!query.trim()) throw new Error('usage: uni search <query>');
  const store = new Store();
  const hits = store.search(query, opts);
  if (hits.length === 0) {
    console.log(dim('no matches'));
    store.close();
    return;
  }
  for (const h of hits) {
    const what = h.tool_name ? `${h.kind}:${h.tool_name}` : h.role ? `${h.kind}:${h.role}` : h.kind;
    console.log(
      `${cyan(pad(h.agent, 13))}${pad(projTail(h.project_key), 28)}${dim(pad(fmtTs(h.started_at), 18))}${pad(shortId(h.session_id), 12)}${dim(what)}${h.sidechain ? dim(' [sub]') : ''}`,
    );
    console.log(`  ${truncate(h.snip, 160)}`);
    if (h.title) console.log(dim(`  ↳ ${truncate(h.title, 70)}  (uni log ${shortId(h.session_id)})`));
  }
  store.close();
}
