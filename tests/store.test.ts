import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appendFileSync, cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code';
import { CodexAdapter } from '../src/adapters/codex';
import { Store } from '../src/store';
import type { Adapter } from '../src/model';

let tmp: string;
let store: Store;
let adapters: Adapter[];
let claudeMainFile: string;

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'uni-code-test-'));
  cpSync(join(__dirname, 'fixtures'), join(tmp, 'fixtures'), { recursive: true });
  claudeMainFile = join(
    tmp,
    'fixtures/claude/projects/-Users-demo-quokka/aaaaaaaa-1111-2222-3333-444444444444.jsonl',
  );
  adapters = [
    new ClaudeCodeAdapter(join(tmp, 'fixtures', 'claude', 'projects')),
    new CodexAdapter([join(tmp, 'fixtures', 'codex', 'sessions')]),
  ];
  store = new Store(join(tmp, 'store'));
});

afterAll(() => {
  store.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe('Store', () => {
  it('ingests both agents', () => {
    const stats = store.ingestAll(adapters);
    expect(stats.find((s) => s.agent === 'claude-code')?.ingested).toBe(2);
    expect(stats.find((s) => s.agent === 'codex')?.ingested).toBe(4); // bbbbbbbb + cccccccc chain + dddddddd + eeeeeeee fork
    const counts = store.statusCounts();
    expect(counts.find((c) => c.agent === 'claude-code')?.sessions).toBe(2);
    expect(counts.find((c) => c.agent === 'codex')?.sessions).toBe(4);
  });

  it('is idempotent: unchanged files are not re-ingested (same-id rollout pairs included)', () => {
    const stats = store.ingestAll(adapters);
    expect(stats.reduce((n, s) => n + s.ingested, 0)).toBe(0);
    expect(stats.reduce((n, s) => n + s.unchanged, 0)).toBe(6);
    // resumed and forked sessions each exist exactly once — no row theft between them
    expect(store.findSessions('cccccccc')).toHaveLength(1);
    expect(store.findSessions('eeeeeeee')).toHaveLength(1);
    const hits = store.search('otterpond_lru_metrics');
    expect(hits.length).toBeGreaterThan(0);
    expect(new Set(hits.map((h) => h.session_id)).size).toBe(1);
  });

  it('searches across agents in one query', () => {
    const hits = store.search('quokka_deploy_manifest');
    const agents = new Set(hits.map((h) => h.agent));
    expect(agents).toContain('claude-code');
    expect(agents).toContain('codex');
    expect(hits.some((h) => h.snip.includes('«'))).toBe(true);
  });

  it('excludes sidechain sessions from listings unless --all', () => {
    expect(store.listSessions({}).map((s) => s.id)).not.toContain('claude-code:agent-ab12cd34');
    expect(store.listSessions({}).map((s) => s.id)).not.toContain('codex:dddddddd-1111-2222-3333-444444444444');
    expect(store.listSessions({ all: true }).map((s) => s.id)).toContain('claude-code:agent-ab12cd34');
  });

  it('filters by agent and project', () => {
    expect(store.search('quokka_deploy_manifest', { agent: 'codex' }).every((h) => h.agent === 'codex')).toBe(true);
    expect(store.search('quokka_deploy_manifest', { project: 'demo/quokka' }).length).toBeGreaterThan(0);
    expect(store.search('quokka_deploy_manifest', { project: 'no-such-project' })).toHaveLength(0);
  });

  it('resolves sessions by id prefix and returns ordered events', () => {
    const matches = store.findSessions('bbbbbbbb');
    expect(matches).toHaveLength(1);
    const events = store.eventsFor(matches[0]!.id);
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i));
    expect(events).toHaveLength(9);
  });

  it('re-ingests incrementally when a source file grows', () => {
    appendFileSync(
      claudeMainFile,
      JSON.stringify({
        parentUuid: 's1',
        isSidechain: false,
        type: 'assistant',
        uuid: 'a2',
        timestamp: '2026-01-05T10:00:20.000Z',
        cwd: '/Users/demo/quokka',
        sessionId: 'aaaaaaaa-1111-2222-3333-444444444444',
        version: '2.1.203',
        gitBranch: 'main',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Applied the zebrafish_hotfix patch.' }] },
      }) + '\n',
    );
    const stats = store.ingestAll(adapters);
    expect(stats.find((s) => s.agent === 'claude-code')?.ingested).toBe(1);
    const hits = store.search('zebrafish_hotfix');
    expect(hits).toHaveLength(1);
    expect(hits[0]!.agent).toBe('claude-code');
    // no duplicate events after re-ingest
    const session = store.findSessions('aaaaaaaa')[0]!;
    expect(session.event_count).toBe(9);
  });
});
