import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { inspectProject } from '../dist/tools/project-intelligence.js';

test('inspect_project summarizes a repository and skips generated folders', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'myriad-project-'));
  try {
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.mkdir(path.join(root, 'node_modules', 'ignored-package'), { recursive: true });
    await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({
      name: 'fixture-app',
      version: '1.2.3',
      scripts: { test: 'node --test' },
      dependencies: { alpha: '^1.0.0' },
      devDependencies: { beta: '^2.0.0' },
    }));
    await fs.writeFile(path.join(root, 'src', 'index.ts'), 'export const answer = 42;\n');
    await fs.writeFile(path.join(root, 'node_modules', 'ignored-package', 'index.js'), 'ignored');
    const result = await inspectProject({ root, maxDepth: 3, maxEntries: 100 });
    assert.equal(result.root, root);
    assert.equal(result.summary.files, 2);
    assert.equal(result.packageSummary.name, 'fixture-app');
    assert.equal(result.packageSummary.dependencies, 2);
    assert.ok(result.tree.includes('src/'));
    assert.ok(result.tree.includes('  index.ts'));
    assert.ok(!result.tree.some((entry) => entry.includes('node_modules')));
    assert.equal(result.summary.truncated, false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('inspect_project does not disclose a parent repository for a nested project', async () => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'myriad-parent-repo-'));
  const root = path.join(parent, 'nested-project');
  try {
    try {
      execFileSync('git', ['init', '--quiet', parent], { stdio: 'ignore' });
    } catch {
      return; // Git is optional on the target device.
    }
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(path.join(root, 'index.js'), 'export {};\n');
    const result = await inspectProject({ root });
    assert.equal(result.git.available, false, 'a nested project must not inherit its parent repository status');
    assert.match(result.git.reason, /No Git repository rooted/);
  } finally {
    await fs.rm(parent, { recursive: true, force: true });
  }
});

test('inspect_project rejects a file as the project root', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'myriad-project-file-'));
  const file = path.join(root, 'not-a-directory.txt');
  try {
    await fs.writeFile(file, 'nope');
    await assert.rejects(() => inspectProject({ root: file }), /must be a directory/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
