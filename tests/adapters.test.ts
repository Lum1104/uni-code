import { describe, expect, it } from 'vitest';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code';
import { CodexAdapter } from '../src/adapters/codex';

const FIXTURES = join(__dirname, 'fixtures');

describe('ClaudeCodeAdapter', () => {
  const adapter = new ClaudeCodeAdapter(join(FIXTURES, 'claude', 'projects'));

  it('discovers jsonl session files', () => {
    const refs = adapter.discover();
    expect(refs).toHaveLength(2);
    expect(refs.every((r) => r.agent === 'claude-code')).toBe(true);
  });

  it('parses a main session with block-granular events', () => {
    const ref = adapter.discover().find((r) => r.path.includes('aaaaaaaa'))!;
    const parsed = adapter.parse(ref)!;
    const { session, events } = parsed;

    expect(session.id).toBe('claude-code:aaaaaaaa-1111-2222-3333-444444444444');
    expect(session.title).toBe('Fix quokka deploy pipeline'); // from ai-title line
    expect(session.cwd).toBe('/Users/demo/quokka');
    expect(session.gitBranch).toBe('main');
    expect(session.projectKey).toBe('/Users/demo/quokka'); // no .git → falls back to cwd
    expect(session.sidechain).toBe(false);
    expect(session.quarantined).toBe(1); // the deliberately-broken line
    expect(session.startedAt).toBe('2026-01-05T10:00:01.000Z');
    expect(session.endedAt).toBe('2026-01-05T10:00:09.000Z');

    expect(events.map((e) => e.kind)).toEqual([
      'meta', // ai-title
      'message', // user prompt
      'thinking',
      'message',
      'tool_call', // one assistant line → three events
      'tool_result',
      'meta', // file-history-snapshot
      'compaction', // system compact_boundary
    ]);
    const toolCall = events.find((e) => e.kind === 'tool_call')!;
    expect(toolCall.toolName).toBe('Bash');
    expect(toolCall.text).toContain('gen_manifest.py');
    // raw lives on the first event derived from each source line
    const assistantBurst = events.filter((e) => e.ts === '2026-01-05T10:00:05.000Z');
    expect(assistantBurst.map((e) => e.raw != null)).toEqual([true, false, false]);
    const system = events.at(-1)!;
    expect(system.text).toBe('compact_boundary');
  });

  it('marks agent-*.jsonl transcripts as sidechain sessions', () => {
    const ref = adapter.discover().find((r) => r.path.includes('agent-'))!;
    const parsed = adapter.parse(ref)!;
    expect(parsed.session.sidechain).toBe(true);
    expect(parsed.session.id).toBe('claude-code:agent-ab12cd34');
    expect(parsed.events).toHaveLength(2);
    expect(parsed.events.every((e) => e.sidechain)).toBe(true);
  });
});

describe('CodexAdapter', () => {
  const adapter = new CodexAdapter([join(FIXTURES, 'codex', 'sessions')]);

  it('discovers rollout files recursively, grouping same-id files into one ref', () => {
    const refs = adapter.discover();
    expect(refs).toHaveLength(4); // bbbbbbbb + cccccccc (two files, one group) + dddddddd + eeeeeeee
    expect(refs.filter((r) => r.path.includes('cccccccc'))).toHaveLength(1);
  });

  it('keeps its own identity when a forked rollout replays the parent session_meta', () => {
    const ref = adapter.discover().find((r) => r.path.includes('eeeeeeee'))!;
    const parsed = adapter.parse(ref)!;
    expect(parsed.session.id).toBe('codex:eeeeeeee-1111-2222-3333-444444444444'); // NOT the replayed cccccccc
    expect(parsed.session.startedAt).toBe('2026-01-07T09:00:00.000Z'); // not clobbered by the replayed meta
    expect(parsed.events.some((e) => e.text?.includes('otterpond_arc_policy'))).toBe(true);
  });

  it('resolves a resumed session to its newest rollout, fingerprinting the whole group', () => {
    const ref = adapter.discover().find((r) => r.path.includes('cccccccc'))!;
    expect(ref.path).toContain('rollout-2026-01-06T10-00-00'); // newest file wins
    const head = join(FIXTURES, 'codex/sessions/2026/01/06/rollout-2026-01-06T09-00-00-cccccccc-1111-2222-3333-444444444444.jsonl');
    const tail = join(FIXTURES, 'codex/sessions/2026/01/06/rollout-2026-01-06T10-00-00-cccccccc-1111-2222-3333-444444444444.jsonl');
    expect(ref.size).toBe(statSync(head).size + statSync(tail).size); // any member changing re-triggers ingest
    const parsed = adapter.parse(ref)!;
    expect(parsed.session.id).toBe('codex:cccccccc-1111-2222-3333-444444444444');
    expect(parsed.events.some((e) => e.text?.includes('otterpond_lru_metrics'))).toBe(true); // continuation kept
    expect(parsed.events.some((e) => e.text?.includes('eviction policy'))).toBe(true); // replayed history kept
  });

  it('marks nested subagent thread_spawn sessions as sidechain', () => {
    const ref = adapter.discover().find((r) => r.path.includes('dddddddd'))!;
    const parsed = adapter.parse(ref)!;
    expect(parsed.session.sidechain).toBe(true);
    expect(parsed.events.every((e) => e.kind === 'meta' || e.sidechain)).toBe(true);
  });

  it('parses a rollout into canonical events, skipping the event_msg stream', () => {
    const parsed = adapter.parse(adapter.discover().find((r) => r.path.includes('bbbbbbbb'))!)!;
    const { session, events } = parsed;

    expect(session.id).toBe('codex:bbbbbbbb-1111-2222-3333-444444444444');
    expect(session.nativeId).toBe('bbbbbbbb-1111-2222-3333-444444444444'); // from session_meta payload.id
    expect(session.cwd).toBe('/Users/demo/quokka');
    expect(session.gitBranch).toBe('main');
    expect(session.startedAt).toBe('2026-01-05T11:00:00.000Z');
    expect(session.endedAt).toBe('2026-01-05T11:00:09.000Z');
    // developer <user_instructions> is not a title; first real user prompt is
    expect(session.title).toBe('Refactor the quokka_deploy_manifest schema');

    expect(events.map((e) => e.kind)).toEqual([
      'meta', // session_meta
      'meta', // turn_context
      'message', // developer
      'message', // user
      'thinking', // reasoning summary
      'tool_call', // function_call shell
      'tool_result', // function_call_output
      'message', // assistant — via response_item, NOT event_msg
      'compaction', // compacted
    ]);
    expect(events.some((e) => e.raw?.includes('token_count'))).toBe(false); // event_msg dropped
    const call = events.find((e) => e.kind === 'tool_call')!;
    expect(call.toolName).toBe('shell');
    expect(call.text).toContain('rg');
  });
});
