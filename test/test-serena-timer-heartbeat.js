import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const originalHome = process.env.HOME;
const testHome = await fs.mkdtemp(path.join(os.tmpdir(), 'myriad-serena-timer-'));
process.env.HOME = testHome;
const { serenaTimerHeartbeat } = await import('../dist/nexus/serena-timer.js');

test.after(async () => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  await fs.rm(testHome, { recursive: true, force: true });
});

test('Serena timer starts with a persisted one-hour default and heartbeats task boundaries', async () => {
  const started = await serenaTimerHeartbeat({ action: 'start', task: 'MC optimization' });
  assert.equal(started.started, true);
  assert.equal(started.durationMs, 60 * 60 * 1000);
  assert.equal(started.shouldContinue, true);
  const heartbeat = await serenaTimerHeartbeat({ action: 'heartbeat', timerId: started.timerId, task: 'Fixing menu startup' });
  assert.equal(heartbeat.heartbeatCount, 1);
  assert.equal(heartbeat.task, 'Fixing menu startup');
  assert.equal(heartbeat.shouldContinue, true);
  await serenaTimerHeartbeat({ action: 'stop', timerId: started.timerId });
});

test('Serena timer refuses a second start while the current timer is active', async () => {
  const first = await serenaTimerHeartbeat({ action: 'start', durationMinutes: 30 });
  const second = await serenaTimerHeartbeat({ action: 'start', durationMinutes: 10 });
  assert.equal(first.started, true);
  assert.equal(second.started, false);
  assert.equal(second.timerId, first.timerId);
  await serenaTimerHeartbeat({ action: 'stop', timerId: first.timerId });
});

test('Serena timer expires at the duration boundary and stops continuation', async () => {
  const started = await serenaTimerHeartbeat({ action: 'start', durationMinutes: 1 });
  const realNow = Date.now;
  try {
    Date.now = () => started.startedAt + 60_000;
    const heartbeat = await serenaTimerHeartbeat({ action: 'heartbeat', timerId: started.timerId });
    assert.equal(heartbeat.status, 'completed');
    assert.equal(heartbeat.shouldContinue, false);
    assert.equal(heartbeat.remainingMs, 0);
  } finally {
    Date.now = realNow;
  }
});

test('Serena timer can be stopped early and rejects stale timer IDs', async () => {
  const started = await serenaTimerHeartbeat({ action: 'start', durationMinutes: 60 });
  await assert.rejects(() => serenaTimerHeartbeat({ action: 'stop', timerId: '00000000-0000-4000-8000-000000000000' }), /does not match/);
  const stopped = await serenaTimerHeartbeat({ action: 'stop', timerId: started.timerId });
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.shouldContinue, false);
});
