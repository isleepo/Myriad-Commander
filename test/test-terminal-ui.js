import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeAgentOutput, hasReasoningEvents } from '../dist/terminal-ui/agent-events.js';
import { buildOpenCodeArgs, parseOpenCodeJsonLine } from '../dist/terminal-ui/opencode-sessions.js';

test('OpenCode JSON stream separates visible reasoning, assistant text, and tool activity', () => {
  const stream = [
    JSON.stringify({ type: 'reasoning', part: { type: 'reasoning', text: 'Inspect the parser first.' } }),
    JSON.stringify({ type: 'text', part: { type: 'text', text: 'I found the relevant module.' } }),
    JSON.stringify({ type: 'tool_use', part: { tool: 'read_file', state: { status: 'completed', title: 'Read source', input: { file: 'index.ts' }, output: 'source text' } } }),
  ].join('\n');
  const decoded = decodeAgentOutput('opencode', stream);
  assert.equal(decoded.reasoning.length, 1);
  assert.equal(decoded.reasoning[0].text, 'Inspect the parser first.');
  assert.equal(decoded.text[0].text, 'I found the relevant module.');
  assert.equal(decoded.tools[0].text, 'read_file');
  assert.equal(hasReasoningEvents(stream), true);
});

test('Codex item events expose reasoning and agent messages when supplied', () => {
  const stream = [
    JSON.stringify({ type: 'item.completed', item: { type: 'reasoning', text: 'Checking constraints.' } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Review complete.' } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'git status', status: 'completed' } }),
  ].join('\n');
  const decoded = decodeAgentOutput('codex', stream);
  assert.equal(decoded.reasoning[0].text, 'Checking constraints.');
  assert.equal(decoded.text[0].text, 'Review complete.');
  assert.match(decoded.tools[0].text, /git status/);
});

test('plain-text providers remain readable and do not fabricate thoughts', () => {
  const decoded = decodeAgentOutput('claude-code', 'Reviewing files.\nFound two issues.');
  assert.equal(decoded.text[0].text, 'Reviewing files.\nFound two issues.');
  assert.equal(decoded.reasoning.length, 0);
  assert.equal(hasReasoningEvents('ordinary output'), false);
});

test('OpenCode session stream captures persistent session ID and reasoning blocks', () => {
  const event = parseOpenCodeJsonLine(JSON.stringify({
    type: 'reasoning', sessionID: 'ses_1234567890', part: { type: 'reasoning', text: 'Planning the edit.' },
  }));
  assert.equal(event.sessionId, 'ses_1234567890');
  assert.deepEqual(event.events, [{ kind: 'reasoning', text: 'Planning the edit.' }]);
});

test('OpenCode tool events preserve useful activity and step completion metadata', () => {
  const tool = parseOpenCodeJsonLine(JSON.stringify({
    type: 'tool_use', sessionID: 'ses_test', part: {
      tool: 'edit', state: { status: 'completed', title: 'Update source', input: { filePath: 'src/main.ts' }, output: 'updated' },
    },
  }));
  assert.equal(tool.events[0].kind, 'tool');
  assert.match(tool.events[0].text, /edit/);
  assert.match(tool.events[0].text, /Update source/);
  const finish = parseOpenCodeJsonLine(JSON.stringify({
    type: 'step_finish', part: { reason: 'stop', tokens: { output: 128 } },
  }));
  assert.match(finish.events[0].text, /128 output tokens/);
});

test('OpenCode error events become visible error messages', () => {
  const event = parseOpenCodeJsonLine(JSON.stringify({ type: 'error', error: { message: 'Provider unavailable' } }));
  assert.deepEqual(event.events, [{ kind: 'error', text: 'Provider unavailable' }]);
});

test('OpenCode follow-ups reuse the session ID and permission auto-approval stays opt-in', () => {
  const safe = buildOpenCodeArgs({ title: 'MC UI', autoApprove: false }, 'inspect the project');
  assert.ok(safe.includes('--thinking'));
  assert.ok(safe.includes('--format') && safe.includes('json'));
  assert.ok(!safe.includes('--auto'));
  assert.equal(safe.at(-1), 'inspect the project');
  const resumed = buildOpenCodeArgs({ title: 'MC UI', autoApprove: true, opencodeSessionId: 'ses_existing' }, 'continue');
  assert.ok(resumed.includes('--auto'));
  assert.ok(resumed.includes('--session'));
  assert.ok(resumed.includes('ses_existing'));
  assert.ok(!resumed.includes('--title'));
});
