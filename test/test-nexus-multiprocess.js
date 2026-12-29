import './helpers/test-home.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('Nexus multiprocess tests start from an isolated home', () => {
  assert.match(os.homedir(), /dc-test-home-/);
});

test('Nexus state mutations from separate processes do not overwrite each other', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'mc-nexus-multiprocess-'));
  const script = `
    import { registerNexusSession, listNexusSessions } from './dist/nexus/store.js';
    if (process.argv[1] === 'register') {
      await registerNexusSession({ displayName: process.argv[2] });
    } else {
      process.stdout.write(JSON.stringify(await listNexusSessions()));
    }
  `;
  const env = { ...process.env, HOME: home };
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const { listNexusSessions } = await import('../dist/nexus/store.js');
    assert.equal((await listNexusSessions()).length, 0);
    await Promise.all(Array.from({ length: 12 }, (_, index) =>
      execFileAsync(process.execPath, ['--input-type=module', '-e', script, 'register', `Worker ${index}`], { cwd: root, env })
    ));
    const sessions = await listNexusSessions();
    assert.equal(sessions.length, 12);
    assert.deepEqual(new Set(sessions.map((session) => session.displayName)).size, 12);
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});


test('Nexus recovers a stale state lock left by a terminated process', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'mc-nexus-stale-lock-'));
  const directory = path.join(home, '.myriad-commander');
  const lock = path.join(directory, 'nexus-state.json.lock');
  const script = `
    import { registerNexusSession } from './dist/nexus/store.js';
    await registerNexusSession({ displayName: process.argv[1] });
  `;
  try {
    await fs.mkdir(lock, { recursive: true });
    const stale = new Date(Date.now() - 60000);
    await fs.utimes(lock, stale, stale);
    await Promise.all(Array.from({ length: 8 }, (_, index) =>
      execFileAsync(process.execPath, ['--input-type=module', '-e', script, `Recovered Writer ${index}`], {
        cwd: root,
        env: { ...process.env, HOME: home },
      })
    ));
    const state = JSON.parse(await fs.readFile(path.join(directory, 'nexus-state.json'), 'utf8'));
    assert.equal(state.sessions.length, 8);
    assert.equal(new Set(state.sessions.map((session) => session.displayName)).size, 8);
    await assert.rejects(fs.stat(lock), { code: 'ENOENT' });
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});


test('message retention pruning keeps session unread counts accurate', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'mc-nexus-prune-'));
  const directory = path.join(home, '.myriad-commander');
  const sessionId = '11111111-1111-4111-8111-111111111111';
  const stateFile = path.join(directory, 'nexus-state.json');
  const messages = Array.from({ length: 2001 }, (_, index) => ({
    id: `message-${index}`,
    from: 'source',
    to: sessionId,
    kind: 'direct',
    text: 'unread',
    createdAt: index + 1,
    ...(index % 2 === 0 ? { readAt: index + 1 } : {}),
  }));
  const state = {
    version: 1,
    sessions: [{
      id: sessionId,
      displayName: 'Retention Test',
      state: 'available',
      activity: 'Idle',
      createdAt: 1,
      updatedAt: 1,
      lastSeenAt: 1,
      unreadCount: 1000,
    }],
    messages,
  };
  const script = `
    import { updateNexusSession } from './dist/nexus/store.js';
    await updateNexusSession({ sessionId: '${sessionId}', activity: 'trigger prune' });
  `;
  try {
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(stateFile, JSON.stringify(state));
    await execFileAsync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: root,
      env: { ...process.env, HOME: home },
    });
    const saved = JSON.parse(await fs.readFile(stateFile, 'utf8'));
    assert.equal(saved.messages.length, 2000);
    assert.equal(saved.sessions[0].unreadCount, 1000);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});


test('concurrent Nexus messages preserve message history and unread increments', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'mc-nexus-message-race-'));
  const directory = path.join(home, '.myriad-commander');
  const sessionId = '22222222-2222-4222-8222-222222222222';
  const setup = `
    import { registerNexusSession } from './dist/nexus/store.js';
    const session = await registerNexusSession({ displayName: 'Message Race' });
    process.stdout.write(session.id);
  `;
  const send = `
    import { sendNexusOperatorMessage } from './dist/nexus/store.js';
    await sendNexusOperatorMessage({ to: '${sessionId}', text: 'Concurrent message ' + process.argv[1] });
  `;
  try {
    await fs.mkdir(directory, { recursive: true });
    const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', setup], {
      cwd: root,
      env: { ...process.env, HOME: home },
    });
    const actualId = stdout.trim();
    const sendScript = send.split(sessionId).join(actualId);
    await Promise.all(Array.from({ length: 20 }, (_, index) =>
      execFileAsync(process.execPath, ['--input-type=module', '-e', sendScript, String(index)], {
        cwd: root,
        env: { ...process.env, HOME: home },
      })
    ));
    const state = JSON.parse(await fs.readFile(path.join(directory, 'nexus-state.json'), 'utf8'));
    assert.equal(state.messages.length, 20);
    assert.equal(state.sessions[0].unreadCount, 20);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});


test('a failed Nexus mutation releases the lock and does not poison the write queue', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'mc-nexus-lock-release-'));
  const script = `
    import { registerNexusSession, updateNexusSession, listNexusSessions } from './dist/nexus/store.js';
    await registerNexusSession({ displayName: 'First Writer' });
    try { await updateNexusSession({ sessionId: 'missing-session', activity: 'fail' }); } catch {}
    await registerNexusSession({ displayName: 'Second Writer' });
    process.stdout.write(String((await listNexusSessions()).length));
  `;
  try {
    const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: root,
      env: { ...process.env, HOME: home },
    });
    assert.equal(stdout.trim(), '2');
    await assert.rejects(fs.stat(path.join(home, '.myriad-commander', 'nexus-state.json.lock')), { code: 'ENOENT' });
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});
