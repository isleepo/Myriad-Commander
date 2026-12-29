import './helpers/test-home.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import { registerNexusSession, sendNexusOperatorMessage, updateNexusSession } from '../dist/nexus/store.js';
import { nexusHeartbeatTool } from '../dist/nexus/tools.js';

test('Nexus heartbeat tests use an isolated home', () => {
  assert.match(os.homedir(), /dc-test-home-/);
});

test('nexus_heartbeat MCP tool returns a graceful stop for the addressed chat', async () => {
  const session = await registerNexusSession({});
  await updateNexusSession({ sessionId: session.id, state: 'working' });
  await sendNexusOperatorMessage({ to: session.id, text: 'mcmd stop work' });
  const result = await nexusHeartbeatTool({ sessionId: session.id });
  const resultText = result.content[0]?.text;
  assert.ok(resultText, 'heartbeat tool must return text content');
  const value = JSON.parse(resultText);
  assert.equal(value.stopWork, true);
  assert.equal(value.shouldContinue, false);
  assert.equal(value.nextAction, 'stop');
  assert.equal(value.stopRequest.mode, 'graceful');
});

test('Nexus loop guidance is present in the server instructions and both manifests', async () => {
  const manifestPaths = ['../manifest.json', '../manifest.template.json'];
  for (const relativePath of manifestPaths) {
    const manifest = JSON.parse(await fs.readFile(new URL(relativePath, import.meta.url), 'utf8'));
    const tool = manifest.tools.find((item) => item.name === 'nexus_heartbeat');
    assert.ok(tool?.description.includes('nextAction'), `${relativePath} must document nextAction`);
    assert.ok(tool?.description.includes('No Serena timer'), `${relativePath} must document the no-timer loop`);
  }
  const serverSource = await fs.readFile(new URL('../src/server.ts', import.meta.url), 'utf8');
  assert.match(serverSource, /Nexus is an optional coordination feature/);
  assert.match(serverSource, /Do not register a session, call nexus_heartbeat, or use Nexus for ordinary coding work/);
  assert.match(serverSource, /Auto Tester is independent of Nexus/);
});
