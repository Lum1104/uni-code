import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code';
import { CodexAdapter } from '../src/adapters/codex';
import { buildHandoff, buildResume, commandsRun, errorsSeen, filesTouched, renderResume } from '../src/handoff';
import type { EventRow } from '../src/store';
import { Store } from '../src/store';

let tmp: string;
let store: Store;

const ev = (partial: Partial<EventRow>): EventRow => ({
  session_id: 'x',
  seq: 0,
  ts: null,
  kind: 'message',
  role: null,
  text: null,
  tool_name: null,
  sidechain: 0,
  ...partial,
});

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'uni-code-handoff-test-'));
  cpSync(join(__dirname, 'fixtures'), join(tmp, 'fixtures'), { recursive: true });
  store = new Store(join(tmp, 'store'));
  store.ingestAll([
    new ClaudeCodeAdapter(join(tmp, 'fixtures', 'claude', 'projects')),
    new CodexAdapter([join(tmp, 'fixtures', 'codex', 'sessions')]),
  ]);
});

afterAll(() => {
  store.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe('buildHandoff', () => {
  it('defaults to the latest session and extracts goal, outcome, and commands', () => {
    const { markdown, session } = buildHandoff(store, { project: 'demo/quokka' });
    expect(session.agent).toBe('codex'); // 11:00 beats the claude session's 10:00
    expect(markdown).toContain('# Handoff — demo/quokka');
    expect(markdown).toContain('Refactor the quokka_deploy_manifest schema');
    expect(markdown).toContain('## Where it ended');
    expect(markdown).toContain('Schema refactored.');
    expect(markdown).toContain('`rg quokka_deploy_manifest`');
    expect(markdown).toContain('read_session');
  });

  it('resolves an explicit id prefix', () => {
    const { markdown, session } = buildHandoff(store, { id: 'aaaaaaaa' });
    expect(session.agent).toBe('claude-code');
    expect(markdown).toContain('Fix the quokka_deploy_manifest generator');
    expect(markdown).toContain('`cat scripts/gen_manifest.py`');
  });

  it('throws a helpful error for unknown ids and empty filters', () => {
    expect(() => buildHandoff(store, { id: 'zzzzzz' })).toThrow(/no session matches/);
    expect(() => buildHandoff(store, { project: 'no-such-project' })).toThrow(/no sessions found/);
  });
});

describe('buildResume / renderResume', () => {
  const session = (over: Partial<import('../src/store').SessionRow> = {}) =>
    ({
      id: 'codex:test',
      agent: 'codex',
      native_id: 'test-session-id',
      project_key: '/Users/demo/quokka',
      cwd: '/Users/demo/quokka',
      git_branch: 'main',
      started_at: '2026-01-05T11:00:00.000Z',
      ended_at: '2026-01-05T12:00:00.000Z',
      title: 'test',
      sidechain: 0,
      source_path: '/x',
      event_count: 3,
      quarantined: 0,
      ...over,
    }) as import('../src/store').SessionRow;

  it('reuses a recoverable compaction summary verbatim and renders only the live window after it', () => {
    const summary = 'The user asked for a full refactor of the manifest pipeline. Decisions: keep schema v2, drop legacy fields. Next: wire CI.';
    const md = renderResume(session(), [
      ev({ seq: 0, kind: 'message', role: 'user', text: 'old message, should be summarized away' }),
      ev({ seq: 1, kind: 'compaction', text: summary }),
      ev({ seq: 2, kind: 'message', role: 'user', text: 'now add the CI wiring' }),
      ev({ seq: 3, kind: 'tool_call', tool_name: 'shell', text: JSON.stringify({ command: 'npm test' }) }),
      ev({ seq: 4, kind: 'message', role: 'assistant', text: 'CI wired and green.' }),
    ]);
    expect(md).toContain("source agent's own summary");
    expect(md).toContain(summary);
    expect(md).not.toContain('old message, should be summarized away');
    expect(md).toContain('now add the CI wiring');
    expect(md).toContain('CI wired and green.');
  });

  it('falls back to preserved user prompts when the summary is a bare marker', () => {
    const md = renderResume(session(), [
      ev({ seq: 0, kind: 'message', role: 'user', text: 'design the schema' }),
      ev({ seq: 1, kind: 'compaction', text: 'history compacted' }), // too short to be a summary
      ev({ seq: 2, kind: 'message', role: 'assistant', text: 'Done.' }),
    ]);
    expect(md).toContain('summary not recoverable');
    expect(md).toContain('- design the schema');
    expect(md).toContain('Done.');
  });

  it('treats the whole session as the live window when nothing was compacted', () => {
    const md = renderResume(session(), [
      ev({ seq: 0, kind: 'message', role: 'user', text: 'hello' }),
      ev({ seq: 1, kind: 'thinking', role: 'assistant', text: 'internal, must not leak' }),
      ev({ seq: 2, kind: 'message', role: 'assistant', text: 'hi there' }),
    ]);
    expect(md).toContain('the full session');
    expect(md).toContain('**User:**');
    expect(md).toContain('**Assistant:**');
    expect(md).not.toContain('must not leak');
  });

  it('resolves sessions from the store like handoff does', () => {
    const { markdown, session: s } = buildResume(store, { id: 'bbbbbbbb' });
    expect(s.agent).toBe('codex');
    expect(markdown).toContain('# Resume — demo/quokka');
    expect(markdown).toContain('Refactor the quokka_deploy_manifest schema');
  });
});

describe('extraction helpers', () => {
  it('filesTouched reads file_path args and apply_patch hunks, ranked by frequency', () => {
    const edit = JSON.stringify({ file_path: 'src/a.ts', old_string: 'x', new_string: 'y' });
    const patch = JSON.stringify({
      command: ['apply_patch', '*** Begin Patch\n*** Update File: src/b.rs\n@@ -1 +1 @@\n*** Add File: docs/c.md\n*** End Patch'],
    });
    const files = filesTouched([
      ev({ kind: 'tool_call', tool_name: 'Edit', text: edit }),
      ev({ kind: 'tool_call', tool_name: 'Edit', text: edit }),
      ev({ kind: 'tool_call', tool_name: 'shell', text: patch }),
    ]);
    expect(files[0]).toEqual({ path: 'src/a.ts', count: 2 });
    expect(files.map((f) => f.path)).toContain('src/b.rs');
    expect(files.map((f) => f.path)).toContain('docs/c.md');
  });

  it('commandsRun unwraps bash -lc arrays, collapses retries, and flags failures', () => {
    const events = [
      ev({ seq: 0, kind: 'tool_call', text: JSON.stringify({ command: ['bash', '-lc', 'npm test'] }) }),
      ev({ seq: 1, kind: 'tool_result', text: JSON.stringify({ output: '1 failed', metadata: { exit_code: 1 } }) }),
      ev({ seq: 2, kind: 'tool_call', text: JSON.stringify({ command: 'npm test' }) }),
      ev({ seq: 3, kind: 'tool_result', text: 'Command failed with exit code 1' }),
      ev({ seq: 4, kind: 'tool_call', text: JSON.stringify({ command: 'npm run build' }) }),
      ev({ seq: 5, kind: 'tool_result', text: 'ok' }),
    ];
    const cmds = commandsRun(events);
    expect(cmds).toEqual([
      { command: 'npm test', failed: true }, // retry collapsed, either failure detector fires
      { command: 'npm run build', failed: false },
    ]);
  });

  it('errorsSeen keeps the last distinct error lines only', () => {
    const events = [
      ev({ kind: 'tool_result', text: 'TypeError: x is not a function\n  at main.ts:3' }),
      ev({ kind: 'tool_result', text: 'TypeError: x is not a function\n  at main.ts:3' }),
      ev({ kind: 'tool_result', text: 'all good' }),
      ev({ kind: 'tool_result', text: 'build failed: missing module' }),
    ];
    const errs = errorsSeen(events);
    expect(errs).toHaveLength(2);
    expect(errs[0]).toContain('TypeError');
    expect(errs[1]).toContain('build failed');
  });
});
