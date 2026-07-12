import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildMatchQuery, cjkBigrams, indexableText } from '../src/util';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code';
import { Store } from '../src/store';

describe('CJK bigram projection', () => {
  it('builds bigrams code-point safely', () => {
    expect(cjkBigrams('隔离机制')).toEqual(['隔离', '离机', '机制']);
    expect(cjkBigrams('部署')).toEqual(['部署']);
    expect(cjkBigrams('锁')).toEqual(['锁']);
  });

  it('transforms only CJK runs, leaving code intact', () => {
    expect(indexableText('讨论隔离机制的目的')).toBe(' 讨论 论隔 隔离 离机 机制 制的 的目 目的 ');
    expect(indexableText('cat scripts/gen_manifest.py')).toBe('cat scripts/gen_manifest.py');
    expect(indexableText('修复 playwright 部署')).toBe(' 修复  playwright  部署 ');
  });

  it('mirrors the projection in MATCH queries', () => {
    expect(buildMatchQuery('隔离机制')).toBe('"隔离 离机 机制"');
    expect(buildMatchQuery('部署')).toBe('"部署"');
    expect(buildMatchQuery('锁')).toBe('"锁"*');
    expect(buildMatchQuery('修复 playwright')).toBe('"修复" playwright');
    expect(buildMatchQuery('uni-code')).toBe('"uni-code"');
    expect(buildMatchQuery('a "b c"')).toBe('a "b c"'); // explicit FTS5 syntax passes through
  });
});

describe('Chinese search end-to-end', () => {
  let tmp: string;
  let store: Store;

  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), 'uni-cjk-'));
    const dir = join(tmp, 'projects', '-Users-demo-zh');
    mkdirSync(dir, { recursive: true });
    const base = {
      isSidechain: false,
      cwd: '/Users/demo/zh',
      sessionId: 'cccccccc-1111-2222-3333-444444444444',
      version: '2.1.203',
      gitBranch: 'main',
    };
    const lines = [
      {
        ...base,
        parentUuid: null,
        type: 'user',
        uuid: 'u1',
        timestamp: '2026-01-06T09:00:00.000Z',
        message: { role: 'user', content: '讨论隔离机制的目的和优化方案' },
      },
      {
        ...base,
        parentUuid: 'u1',
        type: 'assistant',
        uuid: 'a1',
        timestamp: '2026-01-06T09:00:05.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: '已经完成部署流程，并对token消耗做了优化。' }],
        },
      },
    ];
    writeFileSync(
      join(dir, 'cccccccc-1111-2222-3333-444444444444.jsonl'),
      lines.map((l) => JSON.stringify(l)).join('\n') + '\n',
    );
    store = new Store(join(tmp, 'store'));
    store.ingestAll([new ClaudeCodeAdapter(join(tmp, 'projects'))]);
  });

  afterAll(() => {
    store.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it('matches words inside continuous Chinese runs', () => {
    const hits = store.search('隔离机制');
    expect(hits).toHaveLength(1);
    expect(hits[0]!.snip).toContain('«隔离机制»');
  });

  it('matches two-character words (the trigram dealbreaker)', () => {
    expect(store.search('部署')).toHaveLength(1);
    expect(store.search('优化')).toHaveLength(2);
  });

  it('handles mixed Chinese + ASCII queries', () => {
    const hits = store.search('优化 token');
    expect(hits).toHaveLength(1);
    expect(hits[0]!.snip).toContain('«token»');
    expect(hits[0]!.snip).toContain('«优化»');
  });

  it('does not match what is not there', () => {
    expect(store.search('量子纠缠')).toHaveLength(0);
  });
});
