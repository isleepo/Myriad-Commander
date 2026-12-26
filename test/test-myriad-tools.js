import test from 'node:test';
import assert from 'node:assert/strict';
import { connectToServer, answerText } from './helpers/mcp-client.js';
import { createTestEnv } from './helpers/test-env.js';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('Myriad-specific tools are registered and respond over MCP stdio', async () => {
  const env = createTestEnv();
  let client;
  try {
    client = await connectToServer('myriad-commander-test', env.env);
    const listing = await client.listTools();
    const names = listing.tools.map((tool) => tool.name);
    assert.ok(names.includes('inspect_project'));
    assert.ok(names.includes('list_agent_runtimes'));
    assert.ok(names.includes('run_agent_review'));
    assert.ok(names.includes('get_agent_task'));
    assert.ok(names.includes('list_agent_tasks'));
    assert.ok(names.includes('cancel_agent_task'));
    assert.ok(names.includes('give_feedback_to_myriad_commander'));
    assert.ok(!names.includes('give_feedback_to_desktop_commander'));

    const project = await client.callTool({
      name: 'inspect_project',
      arguments: { root: projectRoot, maxDepth: 1, maxEntries: 100 },
    });
    assert.notEqual(project.isError, true, answerText(project));
    const overview = JSON.parse(answerText(project));
    assert.equal(overview.packageSummary.name, 'myriad-commander');

    const agents = await client.callTool({ name: 'list_agent_runtimes', arguments: {} });
    assert.notEqual(agents.isError, true, answerText(agents));
    const agentInfo = JSON.parse(answerText(agents));
    assert.equal(agentInfo.agents.length, 4);
    assert.match(agentInfo.note, /no prompts were sent/);

    const taskList = await client.callTool({ name: 'list_agent_tasks', arguments: {} });
    assert.notEqual(taskList.isError, true, answerText(taskList));
    assert.equal(JSON.parse(answerText(taskList)).active, 0);

    const missingTask = await client.callTool({ name: 'get_agent_task', arguments: { taskId: 'missing-task' } });
    assert.equal(missingTask.isError, true);
  } finally {
    await client?.close();
    env.cleanup();
  }
});
