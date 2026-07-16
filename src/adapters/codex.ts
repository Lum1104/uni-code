import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import type { Adapter, CanonicalEvent, EventKind, ParsedSession, SourceRef } from '../model.js';
import { capText, oneLine, projectKeyFor, safeStringify, toIso, truncate } from '../util.js';

/**
 * OpenAI Codex CLI — `~/.codex/{sessions,archived_sessions}/YYYY/MM/DD/rollout-*.jsonl`.
 *
 * Envelope per line: `{timestamp, type, payload}`. Canonical content comes from
 * `response_item` payloads; the `event_msg` stream duplicates it (agent_message,
 * user_message) or is telemetry (token_count), so it is deliberately not
 * ingested — see docs/SPEC.md §6.3. Everything else becomes `meta` with raw preserved.
 */
export class CodexAdapter implements Adapter {
  readonly name = 'codex';

  constructor(
    private readonly roots: string[] = [
      join(homedir(), '.codex', 'sessions'),
      join(homedir(), '.codex', 'archived_sessions'),
    ],
  ) {}

  discover(): SourceRef[] {
    // Rollout files are self-contained replays: a resumed session (older CLIs)
    // writes a SECOND file with the same id in its name, replaying history up
    // to the resume point. Group by that id and keep only the newest file —
    // per-file refs would fight over the session row on every ingest.
    const ROLLOUT_ID = /-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;
    const groups = new Map<string, Array<{ path: string; name: string; mtimeMs: number; size: number }>>();
    for (const root of this.roots) {
      if (!existsSync(root)) continue;
      for (const d of readdirSync(root, { recursive: true, withFileTypes: true })) {
        if (!d.isFile() || !d.name.endsWith('.jsonl')) continue;
        const path = join(d.parentPath, d.name);
        try {
          const st = statSync(path);
          const key = ROLLOUT_ID.exec(d.name)?.[1] ?? path;
          const group = groups.get(key) ?? [];
          group.push({ path, name: d.name, mtimeMs: st.mtimeMs, size: st.size });
          groups.set(key, group);
        } catch {
          /* raced deletion */
        }
      }
    }
    const refs: SourceRef[] = [];
    for (const files of groups.values()) {
      files.sort((a, b) => (a.name < b.name ? -1 : 1)); // filenames start with the timestamp
      const newest = files[files.length - 1]!;
      refs.push({
        agent: this.name,
        path: newest.path,
        // Fingerprint spans the whole group, so a new file in the chain (or an
        // append to any member) is detected without re-parsing stable groups.
        mtimeMs: Math.max(...files.map((f) => f.mtimeMs)),
        size: files.reduce((n, f) => n + f.size, 0),
      });
    }
    return refs;
  }

  parse(ref: SourceRef): ParsedSession | null {
    const stem = basename(ref.path, '.jsonl');
    const events: CanonicalEvent[] = [];
    let seq = 0;
    let quarantined = 0;
    let nativeId = stem;
    let cwd: string | null = null;
    let gitBranch: string | null = null;
    let startedAt: string | null = null;
    let minTs: string | null = null;
    let maxTs: string | null = null;
    let firstUserText: string | null = null;
    let sidechain = false;
    let metaSeen = false;

    for (const line of readFileSync(ref.path, 'utf8').split('\n')) {
      const src = line.trim();
      if (!src) continue;
      let d: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(src);
        if (!parsed || typeof parsed !== 'object') throw new Error('not an object');
        d = parsed as Record<string, unknown>;
      } catch {
        quarantined++;
        continue;
      }

      const ts = toIso(d.timestamp);
      if (ts) {
        if (!minTs || ts < minTs) minTs = ts;
        if (!maxTs || ts > maxTs) maxTs = ts;
      }
      const payload = (d.payload ?? {}) as Record<string, unknown>;
      const push = (kind: EventKind, role: string | null, text: string | null, toolName: string | null) => {
        events.push({ seq: seq++, ts, kind, role, text: capText(text), toolName, sidechain, raw: src });
      };

      switch (d.type) {
        case 'session_meta': {
          // A forked/resumed rollout REPLAYS the parent's session_meta later in
          // the file; honoring it would make this session masquerade as its
          // parent (row collision, ingest ping-pong). Identity = first meta only.
          if (!metaSeen) {
            metaSeen = true;
            if (typeof payload.id === 'string') nativeId = payload.id;
            else if (typeof payload.session_id === 'string') nativeId = payload.session_id;
            if (typeof payload.cwd === 'string') cwd = payload.cwd;
            const git = (payload.git ?? {}) as Record<string, unknown>;
            if (typeof git.branch === 'string') gitBranch = git.branch;
            startedAt = toIso(payload.timestamp) ?? ts;
            // Child thread of a multi-agent run: the parent link is either top-level
            // (older) or nested under source.subagent.thread_spawn (current CLIs).
            const src = payload.source;
            sidechain =
              payload.parent_thread_id != null ||
              (src != null && typeof src === 'object' && 'subagent' in (src as Record<string, unknown>));
          }
          push('meta', null, null, null);
          break;
        }
        case 'response_item': {
          switch (payload.type) {
            case 'message': {
              const role = typeof payload.role === 'string' ? payload.role : null;
              const parts: string[] = [];
              if (Array.isArray(payload.content)) {
                for (const c of payload.content) {
                  const t = (c as Record<string, unknown> | null)?.text;
                  if (typeof t === 'string') parts.push(t);
                }
              }
              const text = parts.length ? parts.join('\n') : null;
              push('message', role, text, null);
              // Title heuristic: first real user prompt, not injected <user_instructions>/<environment_context>.
              if (role === 'user' && text && firstUserText == null && !text.trimStart().startsWith('<')) {
                firstUserText = text;
              }
              break;
            }
            case 'reasoning': {
              const parts: string[] = [];
              for (const kk of ['summary', 'content'] as const) {
                const arr = payload[kk];
                if (Array.isArray(arr)) {
                  for (const c of arr) {
                    const t = (c as Record<string, unknown> | null)?.text;
                    if (typeof t === 'string') parts.push(t);
                  }
                }
              }
              push('thinking', 'assistant', parts.length ? parts.join('\n') : null, null);
              break;
            }
            case 'function_call':
              push(
                'tool_call',
                'assistant',
                typeof payload.arguments === 'string' ? payload.arguments : safeStringify(payload.arguments),
                typeof payload.name === 'string' ? payload.name : null,
              );
              break;
            case 'custom_tool_call':
              push(
                'tool_call',
                'assistant',
                typeof payload.input === 'string' ? payload.input : safeStringify(payload.input),
                typeof payload.name === 'string' ? payload.name : null,
              );
              break;
            case 'function_call_output':
            case 'custom_tool_call_output': {
              const out = payload.output;
              const text =
                typeof out === 'string'
                  ? out
                  : typeof (out as Record<string, unknown> | null)?.output === 'string'
                    ? ((out as Record<string, unknown>).output as string)
                    : safeStringify(out);
              push('tool_result', null, text, null);
              break;
            }
            case 'web_search_call':
              push('tool_call', 'assistant', safeStringify(payload.action), 'web_search');
              break;
            default:
              push('meta', null, null, null);
          }
          break;
        }
        case 'event_msg':
          // Deliberately not ingested: duplicates response_item content or is telemetry.
          continue;
        case 'compacted':
          // Context compaction point. payload.message is often empty and the real
          // summary lives in payload.replacement_history as ENCRYPTED content —
          // not recoverable; consumers fall back to preserved user prompts (raw keeps it all).
          push(
            'compaction',
            null,
            typeof payload.message === 'string' && payload.message.trim() ? payload.message : null,
            null,
          );
          break;
        default:
          // turn_context, world_state, future types — structure only, raw preserved.
          push('meta', null, null, null);
      }
    }

    if (events.length === 0 && quarantined === 0) return null;

    return {
      session: {
        id: `${this.name}:${nativeId}`,
        agent: this.name,
        nativeId,
        projectKey: projectKeyFor(cwd),
        cwd,
        gitBranch,
        startedAt: startedAt ?? minTs,
        endedAt: maxTs,
        title: firstUserText ? truncate(oneLine(firstUserText), 80) : null,
        sidechain,
        sourcePath: ref.path,
        sourceMtimeMs: ref.mtimeMs,
        sourceSize: ref.size,
        quarantined,
      },
      events,
    };
  }
}
