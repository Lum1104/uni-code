import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import type { Adapter, CanonicalEvent, EventKind, ParsedSession, SourceRef } from '../model.js';
import { capText, extractTextBlocks, oneLine, projectKeyFor, safeStringify, toIso, truncate } from '../util.js';

/**
 * Claude Code — `~/.claude/projects/<flattened-cwd>/<session>.jsonl`.
 *
 * One JSONL file per conversation stream. `<uuid>.jsonl` are main sessions,
 * `agent-*.jsonl` are subagent transcripts (ingested with sidechain = true),
 * `journal.jsonl` is workflow bookkeeping (skipped). Line schemas vary by
 * `type` and by CLI version; anything unrecognized becomes a `meta` event.
 */
/** Fallback-title candidates: skip injected wrappers (<command-name>, <local-command-caveat>, pasted XML). */
function titleworthy(text: string | null): text is string {
  return text != null && text.trim().length > 0 && !text.trimStart().startsWith('<');
}

export class ClaudeCodeAdapter implements Adapter {
  readonly name = 'claude-code';

  constructor(private readonly root: string = join(homedir(), '.claude', 'projects')) {}

  discover(): SourceRef[] {
    if (!existsSync(this.root)) return [];
    const refs: SourceRef[] = [];
    for (const d of readdirSync(this.root, { recursive: true, withFileTypes: true })) {
      if (!d.isFile() || !d.name.endsWith('.jsonl') || d.name === 'journal.jsonl') continue;
      const path = join(d.parentPath, d.name);
      try {
        const st = statSync(path);
        refs.push({ agent: this.name, path, mtimeMs: st.mtimeMs, size: st.size });
      } catch {
        /* raced deletion */
      }
    }
    return refs;
  }

  parse(ref: SourceRef): ParsedSession | null {
    const stem = basename(ref.path, '.jsonl');
    const sidechainSession = stem.startsWith('agent-');
    const events: CanonicalEvent[] = [];
    let seq = 0;
    let quarantined = 0;
    let cwd: string | null = null;
    let gitBranch: string | null = null;
    let minTs: string | null = null;
    let maxTs: string | null = null;
    let aiTitle: string | null = null;
    let summaryTitle: string | null = null;
    let firstUserText: string | null = null;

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
      if (cwd == null && typeof d.cwd === 'string') cwd = d.cwd;
      if (gitBranch == null && typeof d.gitBranch === 'string') gitBranch = d.gitBranch;

      const lineSidechain = sidechainSession || d.isSidechain === true;
      let firstOfLine = true;
      const push = (kind: EventKind, role: string | null, text: string | null, toolName: string | null) => {
        events.push({
          seq: seq++,
          ts,
          kind,
          role,
          text: capText(text),
          toolName,
          sidechain: lineSidechain,
          raw: firstOfLine ? src : null,
        });
        firstOfLine = false;
      };

      const type = typeof d.type === 'string' ? d.type : null;
      switch (type) {
        case 'user':
        case 'assistant': {
          const m = (d.message ?? {}) as Record<string, unknown>;
          const role = typeof m.role === 'string' ? m.role : type;
          const content = m.content;
          if (d.isCompactSummary === true) {
            // The agent's own /compact summary, injected as a user message —
            // first-class: it IS the effective context up to this point.
            push('compaction', role, typeof content === 'string' ? content : extractTextBlocks(content), null);
            break;
          }
          if (typeof content === 'string') {
            push('message', role, content, null);
            if (role === 'user' && !lineSidechain && firstUserText == null && titleworthy(content)) firstUserText = content;
          } else if (Array.isArray(content)) {
            for (const b of content) {
              if (!b || typeof b !== 'object') continue;
              const blk = b as Record<string, unknown>;
              switch (blk.type) {
                case 'text': {
                  const text = typeof blk.text === 'string' ? blk.text : null;
                  push('message', role, text, null);
                  if (role === 'user' && !lineSidechain && firstUserText == null && titleworthy(text)) firstUserText = text;
                  break;
                }
                case 'thinking':
                  push('thinking', role, typeof blk.thinking === 'string' ? blk.thinking : null, null);
                  break;
                case 'tool_use':
                  push('tool_call', role, safeStringify(blk.input), typeof blk.name === 'string' ? blk.name : null);
                  break;
                case 'tool_result':
                  push('tool_result', role, extractTextBlocks(blk.content), null);
                  break;
                default:
                  push('meta', role, null, null);
              }
            }
            if (firstOfLine) push('meta', role, null, null); // empty content array — keep the raw line
          } else {
            push('meta', role, null, null);
          }
          break;
        }
        case 'system':
          push(
            d.subtype === 'compact_boundary' ? 'compaction' : 'meta',
            'system',
            typeof d.content === 'string' ? d.content : typeof d.subtype === 'string' ? d.subtype : null,
            null,
          );
          break;
        case 'summary': {
          const s = typeof d.summary === 'string' ? d.summary : null;
          if (s) summaryTitle = s;
          push('meta', null, s, null);
          break;
        }
        case 'ai-title': {
          const t = typeof d.aiTitle === 'string' ? d.aiTitle : typeof d.title === 'string' ? d.title : null;
          if (t) aiTitle = t;
          push('meta', null, t, null);
          break;
        }
        default:
          // attachment, mode, last-prompt, permission-mode, file-history-snapshot,
          // pr-link, queue-operation, … — structure only, preserved in raw.
          push('meta', null, null, null);
      }
    }

    if (events.length === 0 && quarantined === 0) return null;

    const title =
      aiTitle ?? summaryTitle ?? (firstUserText ? truncate(oneLine(firstUserText), 80) : null);
    return {
      session: {
        id: `${this.name}:${stem}`,
        agent: this.name,
        nativeId: stem,
        projectKey: projectKeyFor(cwd),
        cwd,
        gitBranch,
        startedAt: minTs,
        endedAt: maxTs,
        title,
        sidechain: sidechainSession,
        sourcePath: ref.path,
        sourceMtimeMs: ref.mtimeMs,
        sourceSize: ref.size,
        quarantined,
      },
      events,
    };
  }
}
