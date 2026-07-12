import type { Adapter } from '../model.js';
import { ClaudeCodeAdapter } from './claude-code.js';
import { CodexAdapter } from './codex.js';

export { ClaudeCodeAdapter } from './claude-code.js';
export { CodexAdapter } from './codex.js';

/**
 * v1 targets Claude Code and Codex. Additional agents (Gemini CLI, Cursor,
 * opencode, Copilot CLI, …) plug in here by implementing `Adapter`.
 */
export function defaultAdapters(): Adapter[] {
  return [new ClaudeCodeAdapter(), new CodexAdapter()];
}
