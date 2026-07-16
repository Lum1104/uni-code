/**
 * Handoff bundles — roadmap #3. Deterministically distill one session into a
 * markdown context bundle (goal, latest state, files touched, commands,
 * errors, live git status) that the next agent — any agent — picks up.
 * No LLM involved: extraction is pure projection over canonical events.
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { EventRow, SessionRow, Store } from './store.js';
import { oneLine, truncate } from './util.js';

export interface HandoffOptions {
  /** Session id / native-id prefix; default = latest session matching the filters. */
  id?: string;
  project?: string;
  agent?: string;
}

export interface Handoff {
  markdown: string;
  session: SessionRow;
}

const GOAL_CAP = 700;
const STATE_CAP = 1_500;
const ASK_CAP = 220;
const LINE_CAP = 160;

/** Real user prompts only — skip injected wrappers and tool noise. */
function isRealUserText(e: EventRow): e is EventRow & { text: string } {
  return e.kind === 'message' && e.role === 'user' && !!e.text && !e.text.trimStart().startsWith('<');
}

function parseArgs_(text: string | null): Record<string, unknown> | null {
  if (!text) return null;
  try {
    const v: unknown = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Files a session touched, from tool_call arguments (Edit/Write/Read file_path keys, apply_patch hunks). */
export function filesTouched(events: EventRow[]): Array<{ path: string; count: number }> {
  const counts = new Map<string, number>();
  const bump = (p: string) => {
    const clean = p.trim();
    if (!clean || clean.length > 300) return;
    counts.set(clean, (counts.get(clean) ?? 0) + 1);
  };
  for (const e of events) {
    if (e.kind !== 'tool_call' || !e.text) continue;
    const args = parseArgs_(e.text);
    if (args) {
      for (const key of ['file_path', 'path', 'notebook_path']) {
        if (typeof args[key] === 'string') bump(args[key] as string);
      }
    }
    // Codex apply_patch payloads: "*** Update File: src/x.rs" (also Add/Delete)
    for (const m of e.text.matchAll(/\*{3} (?:Update|Add|Delete) File: ([^\n\\"]+)/g)) bump(m[1]!);
  }
  return [...counts.entries()]
    .map(([path, count]) => ({ path, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 15);
}

/** Shell commands a session ran, oldest→newest, with a best-effort failure marker. */
export function commandsRun(events: EventRow[]): Array<{ command: string; failed: boolean }> {
  const out: Array<{ command: string; failed: boolean }> = [];
  for (let i = 0; i < events.length; i++) {
    const e = events[i]!;
    if (e.kind !== 'tool_call') continue;
    const args = parseArgs_(e.text);
    const cmd = args?.command;
    let command: string | null = null;
    if (typeof cmd === 'string') command = cmd;
    else if (Array.isArray(cmd)) {
      const parts = cmd.filter((c): c is string => typeof c === 'string');
      // ["bash","-lc","actual command"] → keep the actual command
      command = parts.length >= 3 && parts[1] === '-lc' ? parts.slice(2).join(' ') : parts.join(' ');
    }
    if (!command) continue;
    // best-effort outcome: the next tool_result within a few events
    let failed = false;
    for (let j = i + 1; j <= i + 3 && j < events.length; j++) {
      const r = events[j]!;
      if (r.kind !== 'tool_result') continue;
      const meta = parseArgs_(r.text);
      const exit = (meta?.metadata as Record<string, unknown> | undefined)?.exit_code ?? meta?.exit_code;
      if (typeof exit === 'number') failed = exit !== 0;
      else if (r.text) failed = /command failed|non-zero exit|exit code [1-9]/i.test(r.text.slice(0, 300));
      break;
    }
    const line = truncate(oneLine(command), LINE_CAP);
    const prev = out[out.length - 1];
    if (prev?.command === line) {
      prev.failed = prev.failed || failed;
      continue; // collapse retry loops
    }
    out.push({ command: line, failed });
  }
  return out;
}

/** Last distinct error lines surfaced by tool results. */
export function errorsSeen(events: EventRow[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const e of events) {
    if (e.kind !== 'tool_result' || !e.text) continue;
    const head = e.text.slice(0, 500);
    // substring match so CamelCase names (TypeError, IOException) hit; "0 failed" is not an error
    if (!/error|exception|traceback|panic|fatal|(?<!\b0 )\bfailed\b/i.test(head)) continue;
    const line = truncate(oneLine(head), LINE_CAP);
    if (seen.has(line)) continue;
    seen.add(line);
    out.push(line);
  }
  return out.slice(-5);
}

/** Live `git status` of the session's project, if it still exists here. */
function gitNow(projectKey: string | null): string[] {
  if (!projectKey || !existsSync(join(projectKey, '.git'))) return [];
  try {
    const raw = execFileSync('git', ['-C', projectKey, 'status', '--porcelain=v1', '--branch'], {
      encoding: 'utf8',
      timeout: 3_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const lines = raw.split('\n').filter(Boolean);
    const shown = lines.slice(0, 13);
    if (lines.length > shown.length) shown.push(`… ${lines.length - shown.length} more changed files`);
    return shown;
  } catch {
    return [];
  }
}

function fmtDate(iso: string | null): string {
  return iso ? `${iso.slice(0, 10)} ${iso.slice(11, 16)}` : '?';
}

function resolveSession(store: Store, opts: HandoffOptions): SessionRow {
  if (opts.id) {
    const matches = store.findSessions(opts.id);
    if (matches.length === 0) throw new Error(`no session matches "${opts.id}"`);
    if (matches.length > 1) {
      const list = matches.map((m) => `  ${m.id} (${fmtDate(m.started_at)})`).join('\n');
      throw new Error(`${matches.length} sessions match "${opts.id}" — use a longer prefix:\n${list}`);
    }
    return matches[0]!;
  }
  const rows = store.listSessions({ limit: 1, project: opts.project, agent: opts.agent });
  if (rows.length === 0) throw new Error('no sessions found — run `uni ingest` first, or relax the project/agent filter');
  return rows[0]!;
}

/** Build the handoff bundle for one session (default: the latest one). */
export function buildHandoff(store: Store, opts: HandoffOptions = {}): Handoff {
  const s = resolveSession(store, opts);
  const events = store.eventsFor(s.id, 0);

  const userTexts = events.filter(isRealUserText);
  const goal = userTexts[0]?.text ?? null;
  const laterAsks = userTexts.slice(1).slice(-3);
  const lastAssistant = [...events].reverse().find((e) => e.kind === 'message' && e.role === 'assistant' && e.text);
  const files = filesTouched(events);
  const commands = commandsRun(events).slice(-8);
  const errors = errorsSeen(events);
  const git = gitNow(s.project_key);

  const md: string[] = [];
  const proj = s.project_key ?? s.cwd ?? 'unknown project';
  md.push(`# Handoff — ${proj.split('/').filter(Boolean).slice(-2).join('/') || proj}`);
  md.push('');
  md.push(
    `From **${s.agent}** session \`${s.native_id}\` · ${fmtDate(s.started_at)} → ${fmtDate(s.ended_at)} · branch \`${s.git_branch ?? '?'}\` · ${s.event_count} events`,
  );
  if (s.title) md.push(`Topic: ${oneLine(s.title)}`);

  if (goal) {
    md.push('', '## Goal (first user prompt)', '', `> ${truncate(oneLine(goal), GOAL_CAP)}`);
  }
  if (laterAsks.length > 0) {
    md.push('', '## Later user asks', '');
    for (const a of laterAsks) md.push(`- ${truncate(oneLine(a.text), ASK_CAP)}`);
  }
  if (lastAssistant?.text) {
    md.push('', '## Where it ended (last assistant message)', '', truncate(oneLine(lastAssistant.text), STATE_CAP));
  }
  if (files.length > 0) {
    md.push('', '## Files touched', '');
    for (const f of files) md.push(`- \`${f.path}\`${f.count > 1 ? ` (×${f.count})` : ''}`);
  }
  if (commands.length > 0) {
    md.push('', '## Commands run (most recent)', '');
    for (const c of commands) md.push(`- \`${c.command}\`${c.failed ? ' — **failed**' : ''}`);
  }
  if (errors.length > 0) {
    md.push('', '## Errors seen', '');
    for (const e of errors) md.push(`- ${e}`);
  }
  if (git.length > 0) {
    md.push('', '## Git status now (live)', '', '```', ...git, '```');
  }
  md.push('', '---', `Full timeline: \`uni log ${s.native_id.slice(0, 10)}\` (CLI) or the read_session tool (MCP), id \`${s.native_id.slice(0, 10)}\`.`);

  return { markdown: md.join('\n'), session: s };
}
