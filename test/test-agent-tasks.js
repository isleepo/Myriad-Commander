import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAgentArgs } from '../dist/tools/agent-tasks.js';

test('agent review commands use read-only or plan permissions by default', () => {
  const claude = buildAgentArgs('claude-code', 'Review the terminal manager.');
  assert.ok(claude.includes('--permission-mode'));
  assert.ok(claude.includes('plan'));
  assert.ok(claude.includes('--no-session-persistence'));

  const codex = buildAgentArgs('codex', 'Review the terminal manager.');
  assert.ok(codex.includes('--sandbox'));
  assert.ok(codex.includes('read-only'));

  const gemini = buildAgentArgs('gemini-cli', 'Review the terminal manager.');
  assert.ok(gemini.includes('--approval-mode'));
  assert.ok(gemini.includes('plan'));

  const opencode = buildAgentArgs('opencode', 'Review the terminal manager.');
  assert.ok(opencode.includes('--agent'));
  assert.ok(opencode.includes('plan'));
});

test('agent model selection is passed as an argument, not shell interpolation', () => {
  const args = buildAgentArgs('codex', 'Review code; do not execute shell input.', 'o3');
  assert.ok(args.includes('--model'));
  assert.ok(args.includes('o3'));
  assert.ok(args.includes('Review code; do not execute shell input.'));
});
