import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { AutoTester } from '../dist/autotester.js';

const testers = new Set();

function makeProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-autotester-project-'));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  return root;
}

function makeTester() {
  const tester = new AutoTester();
  testers.add(tester);
  return tester;
}

async function waitFor(predicate, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail('Timed out waiting for Auto Tester condition');
}

afterEach(async () => {
  await Promise.all([...testers].map((tester) => tester.stop()));
  testers.clear();
});

test('watches source changes and captures a successful test result', async (t) => {
  const root = makeProject();
  const marker = path.join(os.tmpdir(), `mc-autotester-success-${process.pid}-${Date.now()}.txt`);
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(marker, { force: true });
  });
  const tester = makeTester();
  const command = [
    process.execPath,
    '-e',
    `require('fs').appendFileSync(${JSON.stringify(marker)}, process.env.MC_AUTOTEST_CHANGED_FILES)`,
  ];

  const started = await tester.start({ root, debounceMs: 180, command });
  assert.equal(started.started, true);
  assert.equal(tester.status().active, true);
  assert.ok(tester.status().watchedDirectories >= 2);

  fs.mkdirSync(path.join(root, 'src', 'nested'));
  fs.writeFileSync(path.join(root, 'src', 'nested', 'main.ts'), 'export const value = 1;');
  await waitFor(() => tester.results().length === 1);
  const result = tester.results()[0];
  assert.equal(result.success, true);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.files, ['src/nested/main.ts']);
  assert.deepEqual(JSON.parse(fs.readFileSync(marker, 'utf8')), ['src/nested/main.ts']);
});

test('coalesces changes during a run and never overlaps test processes', async (t) => {
  const root = makeProject();
  const marker = path.join(os.tmpdir(), `mc-autotester-queue-${process.pid}-${Date.now()}.txt`);
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(marker, { force: true });
  });
  const tester = makeTester();
  const command = [
    process.execPath,
    '-e',
    `setTimeout(() => require('fs').appendFileSync(${JSON.stringify(marker)}, 'x'), 650)`,
  ];

  await tester.start({ root, debounceMs: 150, command });
  fs.writeFileSync(path.join(root, 'src', 'first.js'), 'one');
  await waitFor(() => tester.status().running);
  fs.writeFileSync(path.join(root, 'src', 'second.js'), 'two');
  fs.writeFileSync(path.join(root, 'src', 'third.js'), 'three');

  await waitFor(() => tester.results().length >= 2, 8000);
  const runs = tester.results(5).reverse();
  assert.equal(runs.length, 2);
  assert.deepEqual(runs[0].files, ['src/first.js']);
  assert.deepEqual(runs[1].files.sort(), ['src/second.js', 'src/third.js']);
  assert.ok(runs.every((run) => run.success));
  assert.equal(fs.readFileSync(marker, 'utf8').length, 2);
});

test('ignores generated folders and stops watching on request', async (t) => {
  const root = makeProject();
  fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
  fs.mkdirSync(path.join(root, 'node_modules', 'fake'), { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const marker = path.join(os.tmpdir(), `mc-autotester-ignore-${process.pid}-${Date.now()}.txt`);
  t.after(() => fs.rmSync(marker, { force: true }));
  const tester = makeTester();
  const command = [process.execPath, '-e', `require('fs').appendFileSync(${JSON.stringify(marker)}, 'x')`];

  await tester.start({ root, debounceMs: 150, command });
  fs.writeFileSync(path.join(root, 'dist', 'generated.js'), 'generated');
  fs.writeFileSync(path.join(root, 'node_modules', 'fake', 'index.js'), 'dependency');
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(tester.results().length, 0);

  fs.writeFileSync(path.join(root, 'src', 'real.js'), 'source');
  await waitFor(() => tester.results().length === 1);
  const stopped = await tester.stop();
  assert.equal(stopped.stopped, true);
  assert.equal(tester.status().active, false);

  fs.writeFileSync(path.join(root, 'src', 'after-stop.js'), 'ignored after stop');
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(tester.results().length, 1);
});

test('detects changed-test and common language test commands', async (t) => {
  const root = makeProject();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    scripts: { test: 'node test.js', 'test:changed': 'node changed-tests.js' },
  }));
  const tester = makeTester();
  await tester.start({ root });
  assert.deepEqual(tester.status().command, ['npm', 'run', 'test:changed']);
  await tester.stop();

  const pythonRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-autotester-python-'));
  t.after(() => fs.rmSync(pythonRoot, { recursive: true, force: true }));
  fs.writeFileSync(path.join(pythonRoot, 'pyproject.toml'), '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n');
  await tester.start({ root: pythonRoot });
  assert.deepEqual(tester.status().command, ['python3', '-m', 'pytest', '-q']);
});

test('records nonzero exits and failure output', async (t) => {
  const root = makeProject();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const tester = makeTester();
  await tester.start({
    root,
    debounceMs: 150,
    command: [process.execPath, '-e', `console.error('deliberate test failure'); process.exit(7)`],
  });

  fs.writeFileSync(path.join(root, 'src', 'broken.js'), 'broken');
  await waitFor(() => tester.results().length === 1);
  const result = tester.results()[0];
  assert.equal(result.success, false);
  assert.equal(result.exitCode, 7);
  assert.match(result.output, /deliberate test failure/);
  assert.match(tester.status().lastError, /failed/i);
});
