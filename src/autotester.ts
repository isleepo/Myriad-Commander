import fs from 'fs';
import path from 'path';
import { spawn, type ChildProcess } from 'child_process';
import type { FSWatcher } from 'fs';
import { terminateProcessTree } from './utils/process-tree.js';

export interface AutoTesterStartOptions {
  root: string;
  debounceMs?: number;
  command?: string[];
}

export interface AutoTestRun {
  id: number;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  files: string[];
  command: string[];
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  success: boolean;
  cancelled: boolean;
  output: string;
}

const IGNORED_DIRECTORIES = new Set([
  '.git', '.hg', '.svn', 'node_modules', 'dist', 'build', 'coverage',
  'test-results', '.myriad-commander', '.serena', '.next', '.cache',
  '.turbo', '.venv', 'venv', '__pycache__', 'target', 'vendor',
]);
const WATCHED_FILENAMES = new Set([
  'Makefile', 'Dockerfile', 'requirements.txt', 'Pipfile', 'Gemfile',
  'Cargo.lock', 'go.sum', 'poetry.lock', 'uv.lock',
]);
const WATCHED_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json', '.jsonc',
  '.yaml', '.yml', '.toml', '.py', '.rs', '.go', '.java', '.kt',
  '.sh', '.bash', '.ps1', '.html', '.css', '.xml', '.properties', '.gradle', '.kts',
  '.c', '.cc', '.cpp', '.h', '.hpp', '.cs', '.rb', '.php', '.swift', '.dart', '.lua',
]);
const MAX_RUNS = 20;
const MAX_OUTPUT = 24_000;
const TEST_TIMEOUT_MS = 30 * 60 * 1000;

function isRelevantFile(file: string): boolean {
  const base = path.basename(file);
  if (base.startsWith('.') && !/^\.(?:eslintrc|prettierrc)/.test(base)) return false;
  if (/\.(?:log|tmp|swp|swo|bak|orig|rej)$/i.test(base)) return false;
  return WATCHED_FILENAMES.has(base) || WATCHED_EXTENSIONS.has(path.extname(base).toLowerCase());
}

function isWithin(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export class AutoTester {
  private root: string | null = null;
  private command: string[] = [];
  private debounceMs = 900;
  private watchers = new Map<string, FSWatcher>();
  private pendingFiles = new Set<string>();
  private runs: AutoTestRun[] = [];
  private active = false;
  private running = false;
  private child: ChildProcess | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;
  private rescanTimer: NodeJS.Timeout | null = null;
  private runSequence = 0;
  private lastError: string | null = null;
  private currentRun: { id: number; startedAt: string; files: string[]; output: string; cancelled: boolean } | null = null;

  async start(options: AutoTesterStartOptions) {
    const root = fs.realpathSync(options.root);
    if (this.active) {
      if (this.root === root) return { started: false, reason: 'already_running', status: this.status() };
      throw new Error(`Auto Tester is already watching ${this.root}. Stop it before selecting another project.`);
    }

    if (!fs.statSync(root).isDirectory()) throw new Error(`Project root is not a directory: ${root}`);
    const command = options.command?.length ? options.command : this.detectCommand(root);
    if (!command[0]?.trim()) throw new Error('Test command must contain an executable.');

    this.root = root;
    this.command = [...command];
    this.debounceMs = Math.max(150, Math.min(10_000, options.debounceMs ?? 900));
    this.pendingFiles.clear();
    this.lastError = null;
    this.active = true;

    try {
      this.watchTree(root);
      if (this.watchers.size === 0) throw new Error('No project directories could be watched.');
    } catch (error) {
      this.closeWatchers();
      this.active = false;
      this.root = null;
      throw error;
    }
    return { started: true, status: this.status() };
  }

  async stop() {
    if (!this.active && this.watchers.size === 0 && !this.child) return { stopped: false, status: this.status() };
    this.active = false;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    if (this.rescanTimer) clearTimeout(this.rescanTimer);
    this.debounceTimer = null;
    this.rescanTimer = null;
    this.pendingFiles.clear();
    this.closeWatchers();

    const child = this.child;
    let processStopped = true;
    if (child) {
      if (this.currentRun) this.currentRun.cancelled = true;
      processStopped = await terminateProcessTree(child);
      if (!processStopped) this.lastError = `Could not fully terminate Auto Tester process ${child.pid ?? 'unknown'}.`;
      if (this.child === child) {
        await Promise.race([
          new Promise<void>((resolve) => child.once('close', () => resolve())),
          new Promise<void>((resolve) => setTimeout(resolve, 500)),
        ]);
      }
    }
    return { stopped: processStopped, status: this.status() };
  }

  status() {
    return {
      active: this.active,
      root: this.root,
      command: [...this.command],
      debounceMs: this.debounceMs,
      watchedDirectories: this.watchers.size,
      pendingFiles: [...this.pendingFiles].sort(),
      running: this.running,
      currentRun: this.currentRun ? {
        id: this.currentRun.id,
        startedAt: this.currentRun.startedAt,
        files: [...this.currentRun.files],
      } : null,
      lastRun: this.runs[this.runs.length - 1] ?? null,
      lastError: this.lastError,
      completedRuns: this.runs.length,
    };
  }

  results(limit = 5) {
    const bounded = Math.max(1, Math.min(20, Math.floor(limit)));
    return this.runs.slice(-bounded).reverse();
  }

  private detectCommand(root: string): string[] {
    const packagePath = path.join(root, 'package.json');
    if (fs.existsSync(packagePath)) {
      let manifest: any;
      try {
        manifest = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
      } catch (error) {
        throw new Error(`Could not read package.json: ${error instanceof Error ? error.message : String(error)}`);
      }
      const scripts = manifest.scripts ?? {};
      if (scripts['test:changed']) return ['npm', 'run', 'test:changed'];
      if (scripts.test) return ['npm', 'test'];
    }
    if (['pyproject.toml', 'pytest.ini', 'setup.cfg', 'requirements.txt'].some((name) => fs.existsSync(path.join(root, name))) || fs.existsSync(path.join(root, 'tests'))) {
      return ['python3', '-m', 'pytest', '-q'];
    }
    if (fs.existsSync(path.join(root, 'Cargo.toml'))) return ['cargo', 'test'];
    if (fs.existsSync(path.join(root, 'go.mod'))) return ['go', 'test', './...'];
    throw new Error('No supported test manifest found. Supply an explicit command array.');
  }

  private watchTree(directory: string) {
    if (!this.active) return;
    if (!this.watchers.has(directory)) {
      let watcher: FSWatcher;
      try {
        watcher = fs.watch(directory, { persistent: true }, (eventType, filename) => {
          if (!this.active || !filename) {
            if (this.active) {
              this.noteDirectoryFiles(directory);
              this.scheduleRescan();
            }
            return;
          }
          const absolute = path.resolve(directory, filename.toString());
          if (!this.root || !isWithin(this.root, absolute)) return;
          const relative = path.relative(this.root, absolute).split(path.sep);
          if (relative.some((part) => IGNORED_DIRECTORIES.has(part))) return;

          try {
            const stat = fs.lstatSync(absolute);
            if (stat.isDirectory() && !stat.isSymbolicLink()) {
              this.scheduleRescan();
              this.watchTree(absolute);
              this.noteDirectoryFiles(absolute);
              return;
            }
            if (stat.isFile() && isRelevantFile(absolute)) this.noteChange(absolute);
          } catch {
            if (eventType === 'rename') this.scheduleRescan();
            if (isRelevantFile(absolute)) this.noteChange(absolute);
          }
        });
      } catch (error) {
        this.lastError = `Unable to watch ${directory}: ${error instanceof Error ? error.message : String(error)}`;
        return;
      }
      this.watchers.set(directory, watcher);
      watcher.on('error', (error) => {
        this.lastError = `Watcher error in ${directory}: ${error.message}`;
        watcher.close();
        this.watchers.delete(directory);
        this.scheduleRescan();
      });
    }

    // Always scan children, even when this directory already has a watcher:
    // this is what discovers nested directories created after startup.
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') && entry.name !== '.github') continue;
      if (entry.isDirectory() && !IGNORED_DIRECTORIES.has(entry.name)) {
        this.watchTree(path.join(directory, entry.name));
      }
    }
  }

  private noteDirectoryFiles(directory: string) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (IGNORED_DIRECTORIES.has(entry.name) || entry.name.startsWith('.')) continue;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) this.noteDirectoryFiles(absolute);
      else if (entry.isFile() && isRelevantFile(absolute)) this.noteChange(absolute);
    }
  }

  private scheduleRescan() {
    if (this.rescanTimer) return;
    this.rescanTimer = setTimeout(() => {
      this.rescanTimer = null;
      if (!this.active || !this.root) return;
      for (const directory of [...this.watchers.keys()]) {
        if (!fs.existsSync(directory)) {
          this.watchers.get(directory)?.close();
          this.watchers.delete(directory);
        }
      }
      this.watchTree(this.root);
    }, 100);
  }

  private noteChange(file: string) {
    if (!this.active || !this.root || !isRelevantFile(file)) return;
    const relative = path.relative(this.root, file).split(path.sep).join('/');
    this.pendingFiles.add(relative);
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.runPending();
    }, this.debounceMs);
  }

  private async runPending() {
    if (!this.active || this.running || this.pendingFiles.size === 0 || !this.root) return;
    const files = [...this.pendingFiles].sort();
    this.pendingFiles.clear();
    this.running = true;
    const id = ++this.runSequence;
    const startedAt = new Date().toISOString();
    this.currentRun = { id, startedAt, files, output: '', cancelled: false };

    try {
      await new Promise<void>((resolve) => {
      const child = spawn(this.command[0], this.command.slice(1), {
        cwd: this.root!,
        env: {
          ...process.env,
          MC_AUTOTEST_CHANGED_FILES: JSON.stringify(files),
          MC_AUTOTEST_RUN_ID: String(id),
          MC_AUTOTEST_PROJECT_ROOT: this.root!,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: process.platform === 'win32',
        windowsHide: true,
      });
      this.child = child;

      const append = (chunk: Buffer | string) => {
        if (!this.currentRun || this.currentRun.id !== id) return;
        this.currentRun.output = (this.currentRun.output + chunk.toString()).slice(-MAX_OUTPUT);
      };
      child.stdout?.on('data', append);
      child.stderr?.on('data', append);

      const timeout = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          append('\n[Auto Tester] Test command exceeded the 30-minute limit; terminating.\n');
          void terminateProcessTree(child);
        }
      }, TEST_TIMEOUT_MS);
      timeout.unref();

      let settled = false;
      const finish = (exitCode: number | null, signal: NodeJS.Signals | null, error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (error) append(`\n[Auto Tester] Process error: ${error.message}\n`);
        const finishedAt = new Date().toISOString();
        const current = this.currentRun;
        const output = current?.output ?? '';
        const cancelled = current?.cancelled ?? false;
        this.runs.push({
          id, startedAt, finishedAt,
          durationMs: Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt)),
          files, command: [...this.command], exitCode, signal,
          success: exitCode === 0 && !cancelled,
          cancelled, output,
        });
        if (this.runs.length > MAX_RUNS) this.runs.splice(0, this.runs.length - MAX_RUNS);
        this.lastError = error?.message ?? (exitCode === 0 || cancelled ? null : `Test command failed (exit ${exitCode ?? signal ?? 'unknown'}).`);
        this.child = null;
        this.currentRun = null;
        this.running = false;
        resolve();
      };
      child.once('error', (error) => finish(null, null, error));
      child.once('close', (code, signal) => finish(code, signal));
      });
    } catch (error) {
      const finishedAt = new Date().toISOString();
      const message = error instanceof Error ? error.message : String(error);
      this.runs.push({
        id, startedAt, finishedAt,
        durationMs: Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt)),
        files, command: [...this.command], exitCode: null, signal: null,
        success: false, cancelled: false, output: `[Auto Tester] Could not start test command: ${message}`,
      });
      if (this.runs.length > MAX_RUNS) this.runs.splice(0, this.runs.length - MAX_RUNS);
      this.lastError = message;
      this.currentRun = null;
      this.running = false;
    }

    if (this.active && this.pendingFiles.size > 0 && !this.debounceTimer) {
      this.debounceTimer = setTimeout(() => {
        this.debounceTimer = null;
        void this.runPending();
      }, this.debounceMs);
    }
  }

  private closeWatchers() {
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear();
  }
}

export const autoTester = new AutoTester();
