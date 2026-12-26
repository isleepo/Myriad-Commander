import test from 'node:test';
import assert from 'node:assert/strict';
import { listAgentRuntimes } from '../dist/tools/agents.js';

test('agent discovery reports supported local runtimes without contacting providers', async () => {
  const agents = await listAgentRuntimes();
  assert.deepEqual(agents.map((agent) => agent.id), ['claude-code', 'codex', 'gemini-cli', 'opencode']);
  for (const agent of agents) {
    assert.equal(typeof agent.command, 'string');
    assert.equal(typeof agent.available, 'boolean');
    assert.equal(agent.authentication, 'not checked');
  }
});
