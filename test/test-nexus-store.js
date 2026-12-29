import './helpers/test-home.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  acknowledgeNexusMessage,
  checkNexusInbox,
  listNexusSessions,
  nexusHeartbeat,
  registerNexusSession,
  renameNexusSession,
  requestNexusStop,
  requestNexusPause,
  requestNexusResume,
  saveNexusCheckpoint,
  sendNexusMessage,
  sendNexusOperatorMessage,
  sendNexusReply,
  getNexusConversation,
  updateNexusSession,
} from '../dist/nexus/store.js';

test('Nexus tests use an isolated home and never touch the live registry', () => {
  assert.match(os.homedir(), /dc-test-home-/);
});

test('Nexus registers persistent sessions with unique readable names and stable IDs', async () => {
  const first = await registerNexusSession({ project: '/tmp/project' });
  const second = await registerNexusSession({});
  assert.ok(first.id);
  assert.ok(second.id);
  assert.notEqual(first.id, second.id);
  assert.ok(first.displayName.length > 2);
  assert.notEqual(first.displayName, second.displayName);
  const sessions = await listNexusSessions();
  assert.ok(sessions.some((session) => session.id === first.id));
});

test('Nexus direct messages are private to the selected recipient and acknowledgeable', async () => {
  const sender = await registerNexusSession({});
  const recipient = await registerNexusSession({});
  const third = await registerNexusSession({});
  const message = await sendNexusMessage({ from: sender.id, to: recipient.id, text: 'Keep working; here is a new instruction.' });
  assert.equal(message.to, recipient.id);
  assert.equal((await checkNexusInbox({ sessionId: third.id })).messages.length, 0);
  const inbox = await checkNexusInbox({ sessionId: recipient.id });
  assert.equal(inbox.messages.length, 1);
  assert.equal(inbox.messages[0].text, 'Keep working; here is a new instruction.');
  assert.equal(await acknowledgeNexusMessage({ sessionId: recipient.id, messageId: message.id }), true);
});

test('Nexus serializes concurrent direct messages without losing or duplicating them', async () => {
  const recipient = await registerNexusSession({});
  const sent = await Promise.all(Array.from({ length: 24 }, (_, index) =>
    sendNexusOperatorMessage({ to: recipient.id, text: 'Concurrent ' + index }),
  ));
  assert.equal(new Set(sent.map((message) => message.id)).size, 24);
  const inbox = await checkNexusInbox({ sessionId: recipient.id, markRead: false });
  assert.equal(inbox.messages.length, 24);
  assert.equal(new Set(inbox.messages.map((message) => message.id)).size, 24);
});

test('Nexus inbox pagination is bounded and cursors do not skip same-millisecond messages', async () => {
  const recipient = await registerNexusSession({});
  for (let index = 0; index < 105; index++) {
    await sendNexusOperatorMessage({ to: recipient.id, text: 'Queued item ' + index });
  }
  const first = await checkNexusInbox({ sessionId: recipient.id, markRead: false });
  assert.equal(first.messages.length, 100);
  const second = await checkNexusInbox({ sessionId: recipient.id, after: first.cursor, markRead: false });
  assert.equal(second.messages.length, 5);
  assert.equal(second.messages[0].text, 'Queued item 100');
});

test('Nexus state is stored with owner-only permissions on Unix', async () => {
  if (process.platform === 'win32') return;
  const directory = path.join(os.homedir(), '.myriad-commander');
  const file = await fs.stat(path.join(directory, 'nexus-state.json'));
  const dir = await fs.stat(directory);
  assert.equal(file.mode & 0o777, 0o600);
  assert.equal(dir.mode & 0o777, 0o700);
});

test('Nexus pause and resume requests are session-scoped and clear on acknowledgement', async () => {
  const target = await registerNexusSession({});
  const peer = await registerNexusSession({});
  await updateNexusSession({ sessionId: target.id, state: 'working' });
  const paused = await requestNexusPause(target.id);
  assert.ok(paused.pauseRequest);
  assert.equal(paused.state, 'working');
  assert.equal((await listNexusSessions()).find((item) => item.id === peer.id)?.pauseRequest, undefined);
  const resumedBeforePauseAck = await requestNexusResume(target.id);
  assert.equal(resumedBeforePauseAck.pauseRequest, undefined);
  assert.ok(resumedBeforePauseAck.resumeRequest);
  await updateNexusSession({ sessionId: target.id, state: 'working' });
  const pausedAgain = await requestNexusPause(target.id);
  assert.ok(pausedAgain.pauseRequest);
  const acknowledgedPause = await updateNexusSession({ sessionId: target.id, state: 'paused' });
  assert.equal(acknowledgedPause.pauseRequest, undefined);
  const resumed = await requestNexusResume(target.id);
  assert.ok(resumed.resumeRequest);
  const acknowledgedResume = await updateNexusSession({ sessionId: target.id, state: 'working' });
  assert.equal(acknowledgedResume.resumeRequest, undefined);
});

test('Nexus checkpoints persist summary and remaining work', async () => {
  const session = await registerNexusSession({});
  const saved = await saveNexusCheckpoint({ sessionId: session.id, summary: 'Session registry and inbox complete.', remaining: 'Add pause/resume controls.' });
  assert.equal(saved.checkpoint?.summary, 'Session registry and inbox complete.');
  assert.equal(saved.checkpoint?.remaining, 'Add pause/resume controls.');
  assert.ok(saved.checkpoint?.updatedAt);
});

test('Nexus preserves working sessions when the session cap is reached', async () => {
  const first = await registerNexusSession({ displayName: 'Protected Worker' });
  await updateNexusSession({ sessionId: first.id, state: 'working' });
  for (let index = 1; index < 100; index++) await registerNexusSession({});
  const newest = await registerNexusSession({});
  const sessions = await listNexusSessions();
  assert.equal(sessions.length, 100);
  assert.ok(sessions.some((session) => session.id === first.id));
  assert.ok(sessions.some((session) => session.id === newest.id));
});

test('Nexus chat replies return to the operator conversation panel', async () => {
  const session = await registerNexusSession({});
  await sendNexusOperatorMessage({ to: session.id, text: 'Please continue.' });
  const reply = await sendNexusReply({ sessionId: session.id, text: 'Continuing; checkpoint saved.' });
  assert.equal(reply.from, session.id);
  assert.equal(reply.to, 'user');
  const conversation = await getNexusConversation(session.id);
  assert.equal(conversation.length, 2);
  assert.equal(conversation[1].text, 'Continuing; checkpoint saved.');
});

test('Nexus operator messages and session-scoped stop requests do not affect other chats', async () => {
  const target = await registerNexusSession({});
  const peer = await registerNexusSession({});
  await updateNexusSession({ sessionId: target.id, state: 'working', activity: 'Executing task', task: 'Current work unit' });
  const message = await sendNexusOperatorMessage({ to: target.id, text: 'Please check this change while continuing your current task.' });
  const afterMessage = (await listNexusSessions()).find((item) => item.id === target.id);
  assert.equal(afterMessage?.state, 'working');
  assert.equal(afterMessage?.task, 'Current work unit');
  assert.equal(message.from, 'user');
  assert.equal((await checkNexusInbox({ sessionId: target.id })).messages.length, 1);
  assert.equal((await checkNexusInbox({ sessionId: peer.id })).messages.length, 0);
  const stopped = await requestNexusStop({ sessionId: target.id, mode: 'graceful' });
  assert.equal(stopped.stopRequest?.mode, 'graceful');
  assert.equal((await listNexusSessions()).find((item) => item.id === peer.id)?.stopRequest, undefined);
  const acknowledged = await updateNexusSession({ sessionId: target.id, state: 'available' });
  assert.equal(acknowledged.stopRequest, undefined);
});

test('Nexus heartbeat latches mcmd stop work for only the addressed agent', async () => {
  const target = await registerNexusSession({});
  const peer = await registerNexusSession({});
  await updateNexusSession({ sessionId: target.id, state: 'working', task: 'Current bounded task' });
  await sendNexusOperatorMessage({ to: target.id, text: 'mcmd stop work' });
  const stopLatchedAtSend = (await listNexusSessions()).find((item) => item.id === target.id);
  assert.equal(stopLatchedAtSend?.stopRequest?.mode, 'graceful');

  const heartbeat = await nexusHeartbeat({ sessionId: target.id });
  assert.equal(heartbeat.stopWork, true);
  assert.equal(heartbeat.shouldContinue, false);
  assert.equal(heartbeat.nextAction, 'stop');
  assert.equal(heartbeat.stopRequest?.mode, 'graceful');
  assert.equal(heartbeat.messages.length, 1);

  const peerHeartbeat = await nexusHeartbeat({ sessionId: peer.id });
  assert.equal(peerHeartbeat.stopWork, false);
  assert.equal(peerHeartbeat.shouldContinue, true);
  assert.equal(peerHeartbeat.nextAction, 'continue', 'one agent stop must not affect a peer session');

  const repeated = await nexusHeartbeat({ sessionId: target.id, after: heartbeat.cursor });
  assert.equal(repeated.stopWork, true, 'stop remains latched even after the command message is read');
});

test('Nexus agent work loop repeats bounded tasks until a stop heartbeat', async () => {
  const session = await registerNexusSession({});
  await updateNexusSession({ sessionId: session.id, state: 'working', task: 'Loop test task 1' });

  const startup = await nexusHeartbeat({ sessionId: session.id });
  assert.equal(startup.nextAction, 'continue');
  await updateNexusSession({ sessionId: session.id, state: 'working', activity: 'Completed task 1', task: 'Loop test task 2' });

  const secondCycle = await nexusHeartbeat({ sessionId: session.id, after: startup.cursor });
  assert.equal(secondCycle.nextAction, 'continue');
  await sendNexusOperatorMessage({ to: session.id, text: 'mcmd stop work' });

  const stopBoundary = await nexusHeartbeat({ sessionId: session.id, after: secondCycle.cursor });
  assert.equal(stopBoundary.nextAction, 'stop');
  assert.equal(stopBoundary.shouldContinue, false);
});

test('Nexus heartbeat continues when no stop or pause command is pending', async () => {
  const session = await registerNexusSession({});
  await updateNexusSession({ sessionId: session.id, state: 'working' });
  const heartbeat = await nexusHeartbeat({ sessionId: session.id });
  assert.equal(heartbeat.shouldContinue, true);
  assert.equal(heartbeat.nextAction, 'continue');
  assert.equal(heartbeat.stopWork, false);
  assert.equal(heartbeat.pauseRequested, false);
});

test('Nexus heartbeat recognizes only the exact stop command, ignoring case and surrounding whitespace', async () => {
  const target = await registerNexusSession({});
  await updateNexusSession({ sessionId: target.id, state: 'working' });
  await sendNexusOperatorMessage({ to: target.id, text: 'please do not run mcmd stop work yet' });
  const ordinaryMessage = await nexusHeartbeat({ sessionId: target.id });
  assert.equal(ordinaryMessage.stopWork, false);
  assert.equal(ordinaryMessage.shouldContinue, true);

  await sendNexusOperatorMessage({ to: target.id, text: '  MCMD STOP WORK  ' });
  const stopMessage = await nexusHeartbeat({ sessionId: target.id, after: ordinaryMessage.cursor });
  assert.equal(stopMessage.stopWork, true);
  assert.equal(stopMessage.shouldContinue, false);
});

test('Nexus heartbeat blocks new work while paused and allows it after resume', async () => {
  const target = await registerNexusSession({});
  await updateNexusSession({ sessionId: target.id, state: 'working' });
  await requestNexusPause(target.id);
  const paused = await nexusHeartbeat({ sessionId: target.id });
  assert.equal(paused.pauseRequested, true);
  assert.equal(paused.shouldContinue, false);
  assert.equal(paused.nextAction, 'pause');

  await updateNexusSession({ sessionId: target.id, state: 'paused' });
  const acknowledgedPause = await nexusHeartbeat({ sessionId: target.id, after: paused.cursor });
  assert.equal(acknowledgedPause.nextAction, 'pause', 'acknowledging pause must not permit more work');

  await requestNexusResume(target.id);
  const resumed = await nexusHeartbeat({ sessionId: target.id, after: acknowledgedPause.cursor });
  assert.equal(resumed.pauseRequested, false);
  assert.equal(resumed.resumeRequested, true);
  assert.equal(resumed.shouldContinue, true);
  assert.equal(resumed.nextAction, 'continue');

  await updateNexusSession({ sessionId: target.id, state: 'working' });
  const activeAgain = await nexusHeartbeat({ sessionId: target.id, after: resumed.cursor });
  assert.equal(activeAgain.nextAction, 'continue', 'the agent can clear the resume marker after returning to working');
});

test('Nexus graceful stop message never downgrades an existing urgent stop', async () => {
  const target = await registerNexusSession({});
  await updateNexusSession({ sessionId: target.id, state: 'working' });
  await requestNexusStop({ sessionId: target.id, mode: 'now' });
  await sendNexusOperatorMessage({ to: target.id, text: 'mcmd stop work' });
  const heartbeat = await nexusHeartbeat({ sessionId: target.id });
  assert.equal(heartbeat.stopWork, true);
  assert.equal(heartbeat.stopRequest?.mode, 'now');
  assert.equal(heartbeat.shouldContinue, false);
  assert.equal(heartbeat.nextAction, 'stop');
  const pausedState = await updateNexusSession({ sessionId: target.id, state: 'paused' });
  assert.equal(pausedState.stopRequest?.mode, 'now', 'pausing must not acknowledge a pending stop');
  const stopped = await updateNexusSession({ sessionId: target.id, state: 'available' });
  assert.equal(stopped.stopRequest, undefined, 'the stop clears when the agent reports it has stopped');
});

test('Nexus status updates and renames preserve stable session identity', async () => {
  const session = await registerNexusSession({});
  const updated = await updateNexusSession({ sessionId: session.id, state: 'working', activity: 'Reviewing code', task: 'Nexus backend' });
  assert.equal(updated.state, 'working');
  assert.equal(updated.activity, 'Reviewing code');
  const renamed = await renameNexusSession({ sessionId: session.id, displayName: 'Nexus Builder ' + Date.now() });
  assert.equal(renamed.id, session.id);
  assert.ok(renamed.displayName.startsWith('Nexus Builder '));
});
