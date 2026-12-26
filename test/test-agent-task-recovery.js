import test from 'node:test';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('agent task history survives restart and running tasks recover as interrupted', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myriad-agent-recovery-'));
  const stateFile = path.join(dir, 'agent-tasks.json');
  const root = path.join(dir, 'project');
  await fs.mkdir(root);
  process.env.MYRIAD_AGENT_TASKS_FILE = stateFile;

  try {
    await fs.writeFile(stateFile, JSON.stringify([{
      id: 'previous-run-task',
      provider: 'codex',
      root,
      promptPreview: 'Review the project',
      status: 'running',
      pid: 12345,
      startedAt: Date.now() - 5000,
      output: 'Partial review output',
      truncated: false,
    }]));

    const manager = await import('../dist/tools/agent-tasks.js');
    const listed = await manager.listAgentTasksTool();
    const payload = JSON.parse(listed.content[0].text);
    assert.equal(payload.active, 0);
    assert.equal(payload.tasks.length, 1);
    assert.equal(payload.tasks[0].taskId, 'previous-run-task');
    assert.equal(payload.tasks[0].status, 'interrupted');

    await manager.persistAgentTasks();
    const saved = JSON.parse(await fs.readFile(stateFile, 'utf8'));
    assert.equal(saved[0].status, 'interrupted');
    assert.equal(saved[0].output, 'Partial review output');
  } finally {
    delete process.env.MYRIAD_AGENT_TASKS_FILE;
    await fs.rm(dir, { recursive: true, force: true });
  }
});


test('concurrent MC instances merge agent task history instead of overwriting it', { skip: process.platform === 'win32' }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myriad-agent-multiprocess-'));
  const stateFile = path.join(dir, 'agent-tasks.json');
  const home = path.join(dir, 'home');
  const bin = path.join(dir, 'bin');
  const root = path.join(dir, 'project');
  await Promise.all([fs.mkdir(home), fs.mkdir(bin), fs.mkdir(root)]);
  const mockAgent = path.join(bin, 'opencode');
  await fs.writeFile(mockAgent, '#!/usr/bin/env sh\nsleep 0.2\necho mock-review-complete\n', { mode: 0o700 });
  const moduleUrl = new URL('../dist/tools/agent-tasks.js', import.meta.url).href;
  const script = `import { startAgentReview } from ${JSON.stringify(moduleUrl)};\nawait startAgentReview({ provider: 'opencode', prompt: process.argv[1], root: process.argv[2] });`;
  const env = {
    ...process.env,
    HOME: home,
    PATH: `${bin}${path.delimiter}${process.env.PATH || ''}`,
    MYRIAD_AGENT_TASKS_FILE: stateFile,
    MYRIAD_AGENT_CONCURRENCY: '2',
  };

  const run = (prompt) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, prompt, root], {
      cwd: path.resolve('.'), env, stdio: 'ignore',
    });
    child.once('error', reject);
    child.once('close', (code, signal) => code === 0
      ? resolve()
      : reject(new Error(`Agent process failed (code=${code}, signal=${signal}).`)));
  });

  try {
    await Promise.all([run('first concurrent review'), run('second concurrent review')]);
    const saved = JSON.parse(await fs.readFile(stateFile, 'utf8'));
    assert.equal(saved.length, 2);
    assert.deepEqual(saved.map((task) => task.promptPreview).sort(), [
      'first concurrent review',
      'second concurrent review',
    ]);
    assert.ok(saved.every((task) => task.status === 'completed'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});


test('running agent PID is persisted before the child finishes', { skip: process.platform === 'win32' }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myriad-agent-pid-'));
  const stateFile = path.join(dir, 'agent-tasks.json');
  const home = path.join(dir, 'home');
  const bin = path.join(dir, 'bin');
  const root = path.join(dir, 'project');
  await Promise.all([fs.mkdir(home), fs.mkdir(bin), fs.mkdir(root)]);
  await fs.writeFile(path.join(bin, 'opencode'), '#!/usr/bin/env sh\nsleep 1.5\necho mock-review-complete\n', { mode: 0o700 });
  const moduleUrl = new URL('../dist/tools/agent-tasks.js', import.meta.url).href;
  const script = `import { startAgentReview } from ${JSON.stringify(moduleUrl)};\nawait startAgentReview({ provider: 'opencode', prompt: 'PID persistence check', root: process.argv[1] });`;
  const env = {
    ...process.env,
    HOME: home,
    PATH: `${bin}${path.delimiter}${process.env.PATH || ''}`,
    MYRIAD_AGENT_TASKS_FILE: stateFile,
  };
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, root], {
    cwd: path.resolve('.'), env, stdio: 'ignore',
  });
  const closed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve() : reject(new Error(`Agent process exited ${code}.`)));
  });

  try {
    let running;
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      try {
        const saved = JSON.parse(await fs.readFile(stateFile, 'utf8'));
        running = saved.find((task) => task.status === 'running' && Number.isInteger(task.pid));
        if (running) break;
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(running && running.pid > 0, 'expected the active agent PID to be persisted');
    await closed;
    const saved = JSON.parse(await fs.readFile(stateFile, 'utf8'));
    assert.equal(saved[0].status, 'completed');
  } finally {
    if (child.exitCode === null) child.kill('SIGTERM');
    await fs.rm(dir, { recursive: true, force: true });
  }
});
