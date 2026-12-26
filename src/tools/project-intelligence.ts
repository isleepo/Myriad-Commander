import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ServerResult } from '../types.js';
import { configManager } from '../config-manager.js';

const execFileAsync = promisify(execFile);
const IGNORED_DIRECTORIES = new Set([
  '.git', '.hg', '.svn', '.serena', '.idea', '.vscode', '.next', '.nuxt',
  'node_modules', 'vendor', 'dist', 'build', 'coverage', '.cache', '.turbo',
  '.venv', 'venv', '__pycache__', '.pytest_cache', 'target', 'Pods',
]);
const MANIFESTS = [
  'package.json', 'pyproject.toml', 'requirements.txt', 'Pipfile', 'Cargo.toml',
  'go.mod', 'composer.json', 'Gemfile', 'pubspec.yaml', 'build.gradle',
];
const MAX_MANIFEST_BYTES = 256 * 1024;

function isWithin(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export async function resolveProjectRoot(requestedRoot?: string): Promise<string> {
  const requested = path.resolve(requestedRoot?.trim() || process.cwd());
  const realRoot = await fs.realpath(requested);
  const stat = await fs.stat(realRoot);
  if (!stat.isDirectory()) throw new Error('Project root must be a directory.');

  const allowed = await configManager.getValue('allowedDirectories');
  if (Array.isArray(allowed) && allowed.length > 0) {
    const realAllowed = await Promise.all(allowed.filter((entry): entry is string => typeof entry === 'string').map(async (entry) => {
      try { return await fs.realpath(path.resolve(entry)); } catch { return null; }
    }));
    const permitted = realAllowed.some((entry) => entry !== null && isWithin(entry, realRoot));
    if (!permitted) throw new Error('Project root is outside Myriad Commander allowedDirectories. Add the project folder to the configuration first.');
  }
  return realRoot;
}

async function readManifest(root: string, name: string): Promise<unknown> {
  const filePath = path.join(root, name);
  try {
    const stat = await fs.lstat(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_MANIFEST_BYTES) return { note: 'Skipped: manifest exceeds the size limit.' };
    const content = await fs.readFile(filePath, 'utf8');
    if (name === 'package.json' || name === 'composer.json') return JSON.parse(content);
    return content.split(String.fromCharCode(10)).slice(0, 160);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    return { note: `Could not read manifest: ${error instanceof Error ? error.message : String(error)}` };
  }
}

export interface ProjectOverviewOptions {
  root?: string;
  maxDepth?: number;
  maxEntries?: number;
}

export async function inspectProject(options: ProjectOverviewOptions = {}): Promise<Record<string, unknown>> {
  const root = await resolveProjectRoot(options.root);
  const maxDepth = Math.max(1, Math.min(6, Math.floor(options.maxDepth ?? 3)));
  const maxEntries = Math.max(50, Math.min(2000, Math.floor(options.maxEntries ?? 500)));
  const tree: string[] = [];
  const extensions: Record<string, number> = {};
  const directories: string[] = [];
  let fileCount = 0;
  let truncated = false;

  async function walk(directory: string, depth: number, prefix: string): Promise<void> {
    if (depth > maxDepth || tree.length >= maxEntries) {
      truncated = true;
      return;
    }
    let entries;
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch {
      tree.push(`${prefix}[unreadable]`);
      return;
    }
    entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (tree.length >= maxEntries) { truncated = true; return; }
      if (entry.name.startsWith('.') && !['.github', '.vscode'].includes(entry.name)) continue;
      if (entry.isDirectory() && IGNORED_DIRECTORIES.has(entry.name)) continue;
      if (entry.isSymbolicLink()) continue;
      const relative = path.relative(root, path.join(directory, entry.name));
      if (entry.isDirectory()) {
        directories.push(relative);
        tree.push(`${prefix}${entry.name}/`);
        if (depth < maxDepth) await walk(path.join(directory, entry.name), depth + 1, `${prefix}  `);
      } else if (entry.isFile()) {
        fileCount++;
        const extension = path.extname(entry.name).toLowerCase() || '[no extension]';
        extensions[extension] = (extensions[extension] || 0) + 1;
        tree.push(`${prefix}${entry.name}`);
      }
    }
  }

  await walk(root, 1, '');
  const manifests: Record<string, unknown> = {};
  for (const name of MANIFESTS) {
    const value = await readManifest(root, name);
    if (value !== undefined) manifests[name] = value;
  }

  let git: Record<string, unknown> = { available: false };
  try {
    // Only inspect a repository rooted at the requested project directory. Git
    // otherwise discovers a parent repository and can disclose sibling files.
    await fs.lstat(path.join(root, '.git'));
    const result = await execFileAsync('git', ['-C', root, '--no-optional-locks', '-c', 'core.fsmonitor=false', 'status', '--short', '--branch'], {
      timeout: 2500,
      maxBuffer: 64 * 1024,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    });
    git = { available: true, status: result.stdout.trim().split(String.fromCharCode(10)).filter(Boolean).slice(0, 80) };
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    git = {
      available: false,
      reason: err.code === 'ENOENT' ? 'No Git repository rooted at the requested project directory (or Git is not installed).' : 'Git status failed or timed out.',
    };
  }

  const packageJson = manifests['package.json'] as Record<string, any> | undefined;
  const dependencyCount = packageJson
    ? Object.keys(packageJson.dependencies || {}).length + Object.keys(packageJson.devDependencies || {}).length
    : undefined;

  return {
    root,
    summary: { files: fileCount, directories: directories.length, truncated, maxDepth, maxEntries },
    languages: Object.entries(extensions).sort((a, b) => b[1] - a[1]).slice(0, 20).map(([extension, files]) => ({ extension, files })),
    manifests,
    packageSummary: packageJson ? {
      name: packageJson.name,
      version: packageJson.version,
      scripts: packageJson.scripts || {},
      dependencies: dependencyCount,
    } : undefined,
    git,
    tree,
  };
}

export async function inspectProjectTool(args: ProjectOverviewOptions = {}): Promise<ServerResult> {
  try {
    const overview = await inspectProject(args);
    return { content: [{ type: 'text', text: JSON.stringify(overview, null, 2) }] };
  } catch (error) {
    return {
      content: [{ type: 'text', text: `Project inspection failed: ${error instanceof Error ? error.message : String(error)}` }],
      isError: true,
    };
  }
}
