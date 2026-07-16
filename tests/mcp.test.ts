import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code';
import { CodexAdapter } from '../src/adapters/codex';
import { McpHandler } from '../src/mcp';
import { Store } from '../src/store';

let tmp: string;
let store: Store;
let handler: McpHandler;

const req = (id: number, method: string, params?: unknown) => ({ jsonrpc: '2.0', id, method, params });

function callTool(id: number, name: string, args: Record<string, unknown>) {
  const res = handler.handle(req(id, 'tools/call', { name, arguments: args })) as {
    result?: { content: Array<{ type: string; text: string }>; isError: boolean };
    error?: { code: number; message: string };
  };
  return res;
}

function toolText(id: number, name: string, args: Record<string, unknown>): string {
  const res = callTool(id, name, args);
  expect(res.error).toBeUndefined();
  expect(res.result!.content[0]!.type).toBe('text');
  return res.result!.content[0]!.text;
}

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'uni-code-mcp-test-'));
  cpSync(join(__dirname, 'fixtures'), join(tmp, 'fixtures'), { recursive: true });
  store = new Store(join(tmp, 'store'));
  handler = new McpHandler(
    () => store,
    [
      new ClaudeCodeAdapter(join(tmp, 'fixtures', 'claude', 'projects')),
      new CodexAdapter([join(tmp, 'fixtures', 'codex', 'sessions')]),
    ],
  );
});

afterAll(() => {
  store.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe('McpHandler protocol', () => {
  it('negotiates initialize and identifies itself', () => {
    const res = handler.handle(req(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {} })) as any;
    expect(res.result.protocolVersion).toBe('2025-03-26');
    expect(res.result.serverInfo.name).toBe('uni-code');
    expect(res.result.capabilities.tools).toBeDefined();
  });

  it('falls back to the latest protocol version on an unknown one', () => {
    const res = handler.handle(req(2, 'initialize', { protocolVersion: '1999-01-01' })) as any;
    expect(res.result.protocolVersion).toBe('2025-06-18');
  });

  it('ignores notifications and answers ping', () => {
    expect(handler.handle({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeNull();
    const res = handler.handle(req(3, 'ping')) as any;
    expect(res.result).toEqual({});
  });

  it('lists the five tools with schemas', () => {
    const res = handler.handle(req(4, 'tools/list')) as any;
    const names = res.result.tools.map((t: { name: string }) => t.name);
    expect(names).toEqual(['search_history', 'list_sessions', 'read_session', 'get_handoff', 'resume_session']);
    for (const t of res.result.tools) expect(t.inputSchema.type).toBe('object');
  });

  it('rejects unknown methods and unknown tools with JSON-RPC errors', () => {
    expect((handler.handle(req(5, 'resources/list')) as any).error.code).toBe(-32601);
    expect(callTool(6, 'no_such_tool', {}).error!.code).toBe(-32602);
    expect(callTool(7, 'search_history', {}).error!.code).toBe(-32602); // missing query
  });
});

describe('McpHandler tools', () => {
  it('search_history auto-ingests an empty store and finds hits across both agents', () => {
    // no explicit ingest ran before this — the tool must populate the store itself
    const text = toolText(10, 'search_history', { query: 'quokka_deploy_manifest' });
    expect(text).toContain('[claude-code]');
    expect(text).toContain('[codex]');
    expect(text).toContain('«');
    expect(text).toContain('id=');
  });

  it('search_history respects the agent filter and reports zero-hit queries helpfully', () => {
    const codexOnly = toolText(11, 'search_history', { query: 'quokka_deploy_manifest', agent: 'codex' });
    expect(codexOnly).not.toContain('[claude-code]');
    const none = toolText(12, 'search_history', { query: 'xylophone_nonexistent_zz' });
    expect(none).toContain('No matches');
  });

  it('list_sessions returns recent sessions with readable ids', () => {
    const text = toolText(13, 'list_sessions', {});
    expect(text).toContain('[claude-code]');
    expect(text).toContain('[codex]');
    expect(text).toContain('events');
  });

  it('read_session resolves an id prefix and returns the timeline', () => {
    const text = toolText(14, 'read_session', { id: 'bbbbbbbb' });
    expect(text).toContain('[codex]');
    expect(text).toMatch(/#\d{4} /);
    expect(text).toContain('showing events');
  });

  it('read_session from_start returns the head of the session', () => {
    const tail = toolText(15, 'read_session', { id: 'bbbbbbbb', limit: 2 });
    const head = toolText(16, 'read_session', { id: 'bbbbbbbb', limit: 2, from_start: true });
    expect(head).toContain('#0000');
    expect(tail).not.toContain('#0000');
  });

  it('read_session flags unknown ids as errors', () => {
    const res = callTool(17, 'read_session', { id: 'zzzzzzzz' });
    expect(res.result!.isError).toBe(true);
    expect(res.result!.content[0]!.text).toContain('No session matches');
  });

  it('get_handoff returns a markdown bundle for the latest session', () => {
    const text = toolText(18, 'get_handoff', { project: 'demo/quokka' });
    expect(text).toContain('# Handoff — demo/quokka');
    expect(text).toContain('Refactor the quokka_deploy_manifest schema');
    const bad = callTool(19, 'get_handoff', { id: 'zzzzzzzz' });
    expect(bad.result!.isError).toBe(true);
  });

  it('resume_session reconstructs the effective context', () => {
    const text = toolText(20, 'resume_session', { id: 'bbbbbbbb' });
    expect(text).toContain('# Resume — demo/quokka');
    expect(text).toContain('Live window');
  });
});
