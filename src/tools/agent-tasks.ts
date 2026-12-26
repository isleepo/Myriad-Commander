import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { CONFIG_FILE } from '../config.js';
import { randomUUID } from 'node:crypto';
import lockfile from 'proper-lockfile';
import { writeFileAtomic } from '../utils/atomic-write.js';
import type { ServerResult } from '../types.js';
import { resolveProjectRoot } from './project-intelligence.js';

export type AgentProvider = 'claude-code' | 'codex' | 'gemini-cli' | 'opencode';
export type AgentTaskStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'timed_out' | 'interrupted';

interface AgentTask {
  id: string;
  provider: AgentProvider;
  root: string;
  promptPreview: string;
  status: AgentTaskStatus;
  pid: number | undefined;
  startedAt: number;
  finishedAt?: number;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  output: string;
  truncated: boolean;
  process?: ChildProcess;
  timeout?: NodeJS.Timeout;
}

const tasks = new Map<string, AgentTask>();
const ownedTaskIds = new Set<string>();
const taskUpdates = new EventEmitter();

export function onAgentTaskUpdate(listener: (taskId: string) => void): () => void {
  taskUpdates.on('update', listener);
  return () => taskUpdates.off('update', listener);
}

function notifyTaskUpdate(task: AgentTask): void {
  taskUpdates.emit('update', task.id);
}

const MAX_RETAINED_TASKS = 40;
const MAX_OUTPUT_CHARS = 512 * 1024;
const RETURN_OUTPUT_CHARS = 24 * 1024;
const TASKS_FILE = process.env.MYRIAD_AGENT_TASKS_FILE || path.join(path.dirname(CONFIG_FILE), 'agent-tasks.json');
let tasksLoadPromise: Promise<void> | undefined;
let persistQueue: Promise<void> = Promise.resolve();
let pendingAgentStarts = 0;

interface PersistedAgentTask {
  id: string;
  provider: AgentProvider;
  root: string;
  promptPreview: string;
  status: AgentTaskStatus;
  pid?: number;
  startedAt: number;
  finishedAt?: number;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  output?: string;
  truncated?: boolean;
}

async function ensureTasksLoaded(): Promise<void> {
  if (!tasksLoadPromise) {
    tasksLoadPromise = (async () => {
      try {
        const raw = JSON.parse(await fs.readFile(TASKS_FILE, 'utf8')) as PersistedAgentTask[];
        if (!Array.isArray(raw)) return;
        for (const saved of raw.slice(-MAX_RETAINED_TASKS)) {
          if (!saved || typeof saved.id !== 'string' || typeof saved.root !== 'string') continue;
          const savedPidAlive = Number.isInteger(saved.pid) && Number(saved.pid) > 0
            ? (() => { try { process.kill(Number(saved.pid), 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; } })()
            : false;
          const recentlyStartedWithoutPid = !saved.pid && Date.now() - (Number(saved.startedAt) || 0) < 30_000;
          const status: AgentTaskStatus = saved.status === 'running' && !savedPidAlive && !recentlyStartedWithoutPid
            ? 'interrupted'
            : saved.status;
          if (!['running', 'completed', 'failed', 'cancelled', 'timed_out', 'interrupted'].includes(status)) continue;
          if (status !== saved.status) ownedTaskIds.add(saved.id);
          tasks.set(saved.id, {
            id: saved.id,
            provider: saved.provider,
            root: saved.root,
            promptPreview: saved.promptPreview || '',
            status,
            pid: saved.pid,
            startedAt: Number(saved.startedAt) || Date.now(),
            finishedAt: saved.finishedAt || (status === 'interrupted' ? Date.now() : undefined),
            exitCode: saved.exitCode,
            signal: saved.signal,
            output: saved.output || '',
            truncated: Boolean(saved.truncated),
          });
        }
        pruneTasks();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          try {
            await fs.rename(TASKS_FILE, `${TASKS_FILE}.corrupt-${Date.now()}`);
          } catch {
            // Keep startup usable even if a corrupt state file cannot be moved.
          }
        }
      }
    })();
  }
  await tasksLoadPromise;
}

export async function persistAgentTasks(): Promise<void> {
  const records: PersistedAgentTask[] = [...tasks.values()]
    .filter((task) => ownedTaskIds.has(task.id))
    .sort((a, b) => a.startedAt - b.startedAt)
    .slice(-MAX_RETAINED_TASKS)
    .map((task) => ({
      id: task.id,
      provider: task.provider,
      root: task.root,
      promptPreview: task.promptPreview,
      status: task.status,
      pid: task.pid,
      startedAt: task.startedAt,
      finishedAt: task.finishedAt,
      exitCode: task.exitCode,
      signal: task.signal,
      output: task.output.slice(-RETURN_OUTPUT_CHARS),
      truncated: task.truncated || task.output.length > RETURN_OUTPUT_CHARS,
    }));

  const write = persistQueue.then(async () => {
    await fs.mkdir(path.dirname(TASKS_FILE), { recursive: true });
    let lockLost = false;
    const release = await lockfile.lock(TASKS_FILE, {
      realpath: false,
      stale: 30_000,
      update: 10_000,
      retries: { retries: 100, factor: 1.2, minTimeout: 10, maxTimeout: 100 },
      onCompromised: (error) => {
        lockLost = true;
        console.error('Agent task history lock was lost:', error.message);
      },
    });

    try {
      let latest: PersistedAgentTask[] = [];
      try {
        const parsed: unknown = JSON.parse(await fs.readFile(TASKS_FILE, 'utf8'));
        if (Array.isArray(parsed)) {
          latest = parsed.filter((item): item is PersistedAgentTask =>
            Boolean(item && typeof item.id === 'string' && typeof item.root === 'string'));
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          if (error instanceof SyntaxError) {
            await fs.rename(TASKS_FILE, `${TASKS_FILE}.corrupt-${Date.now()}-${process.pid}`).catch(() => undefined);
          } else {
            throw error;
          }
        }
      }

      const merged = new Map<string, PersistedAgentTask>();
      for (const record of latest) merged.set(record.id, record);
      for (const record of records) merged.set(record.id, record);
      const snapshot = [...merged.values()]
        .sort((a, b) => a.startedAt - b.startedAt)
        .slice(-MAX_RETAINED_TASKS);

      await writeFileAtomic(TASKS_FILE, JSON.stringify(snapshot, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
        beforeCommit: () => {
          if (lockLost) throw new Error('Agent task history lock was lost before commit.');
        },
      });
    } finally {
      await release().catch((error) => console.error('Failed to release agent task history lock:', error));
    }
  });
  persistQueue = write.catch(() => undefined);
  await write;
}

function maxConcurrentAgents(): number {
  const termux = process.env.ANDROID_DATA !== undefined || process.env.PREFIX?.includes('/com.termux/');
  const fallback = termux ? 2 : 4;
  const configured = Number.parseInt(process.env.MYRIAD_AGENT_CONCURRENCY || '', 10);
  return Number.isFinite(configured) ? Math.max(1, Math.min(8, configured)) : fallback;
}

function activeTaskCount(): number {
  return [...tasks.values()].filter((task) => task.status === 'running').length;
}

function pruneTasks(): void {
  if (tasks.size <= MAX_RETAINED_TASKS) return;
  const completed = [...tasks.values()]
    .filter((task) => task.status !== 'running')
    .sort((a, b) => (a.finishedAt || a.startedAt) - (b.finishedAt || b.startedAt));
  while (tasks.size > MAX_RETAINED_TASKS && completed.length) {
    const task = completed.shift();
    if (task) tasks.delete(task.id);
  }
}

export function buildAgentArgs(provider: AgentProvider, prompt: string, model?: string): string[] {
  const modelArgs = model ? ['--model', model] : [];
  switch (provider) {
    case 'claude-code':
      return ['-p', prompt, '--permission-mode', 'plan', '--output-format', 'text', '--no-session-persistence', ...modelArgs];
    case 'codex':
      return ['exec', '--sandbox', 'read-only', '--json', ...modelArgs, prompt];
    case 'gemini-cli':
      return ['-p', prompt, '--approval-mode', 'plan', '--output-format', 'text', ...modelArgs];
    case 'opencode':
      return ['run', '--format', 'json', '--agent', 'plan', ...modelArgs, prompt];
  }
}

function signalAgentProcess(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid && process.platform !== 'win32') {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fall back to signalling the direct child if process-group signalling is unavailable.
    }
  }
  child.kill(signal);
}

process.once('exit', () => {
  for (const task of tasks.values()) {
    if (task.status === 'running' && task.process) signalAgentProcess(task.process, 'SIGTERM');
  }
});

function appendOutput(task: AgentTask, chunk: Buffer | string): void {
  task.output += chunk.toString();
  if (task.output.length > MAX_OUTPUT_CHARS) {
    task.output = task.output.slice(-MAX_OUTPUT_CHARS);
    task.truncated = true;
  }
  notifyTaskUpdate(task);
}

function publicTask(task: AgentTask, includeOutput = false): Record<string, unknown> {
  return {
    taskId: task.id,
    provider: task.provider,
    root: task.root,
    status: task.status,
    pid: task.pid,
    startedAt: new Date(task.startedAt).toISOString(),
    finishedAt: task.finishedAt ? new Date(task.finishedAt).toISOString() : undefined,
    durationMs: (task.finishedAt || Date.now()) - task.startedAt,
    exitCode: task.exitCode,
    signal: task.signal,
    promptPreview: task.promptPreview,
    output: includeOutput
      ? (task.output.length > RETURN_OUTPUT_CHARS ? task.output.slice(-RETURN_OUTPUT_CHARS) : task.output)
      : undefined,
    outputTruncated: task.truncated || task.output.length > RETURN_OUTPUT_CHARS,
  };
}

export interface StartAgentReviewOptions {
  provider: AgentProvider;
  prompt: string;
  root?: string;
  model?: string;
  timeout_ms?: number;
}

export async function startAgentReview(options: StartAgentReviewOptions): Promise<Record<string, unknown>> {
  await ensureTasksLoaded();
  if (options.prompt.trim().length === 0) throw new Error('A non-empty review prompt is required.');
  if (options.prompt.length > 20_000) throw new Error('Review prompt exceeds the 20,000 character limit.');
  if (activeTaskCount() + pendingAgentStarts >= maxConcurrentAgents()) {
    throw new Error(`Agent concurrency limit reached (${maxConcurrentAgents()}). Wait for a task to finish or increase MYRIAD_AGENT_CONCURRENCY.`);
  }

  pendingAgentStarts++;
  let root: string;
  try {
    root = await resolveProjectRoot(options.root);
  } catch (error) {
    pendingAgentStarts--;
    throw error;
  }
  const id = randomUUID();
  const task: AgentTask = {
    id,
    provider: options.provider,
    root,
    promptPreview: options.prompt.slice(0, 180),
    status: 'running',
    pid: undefined,
    startedAt: Date.now(),
    output: '',
    truncated: false,
  };
  tasks.set(id, task);
  ownedTaskIds.add(id);
  notifyTaskUpdate(task);
  pendingAgentStarts--;
  pruneTasks();
  await persistAgentTasks().catch(() => undefined);

  const args = buildAgentArgs(options.provider, options.prompt, options.model);
  const child = spawn(options.provider === 'claude-code' ? 'claude'
    : options.provider === 'codex' ? 'codex'
    : options.provider === 'gemini-cli' ? 'gemini'
    : 'opencode', args, {
      cwd: root,
      env: { ...process.env, CI: '1', NO_COLOR: '1', TERM: 'dumb' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
  task.process = child;
  task.pid = child.pid;
  void persistAgentTasks().catch(() => undefined);

  child.stdout?.on('data', (chunk: Buffer) => appendOutput(task, chunk));
  child.stderr?.on('data', (chunk: Buffer) => appendOutput(task, chunk));
  child.on('error', (error) => {
    appendOutput(task, `\n[Myriad Commander] Failed to start agent: ${error.message}\n`);
    task.status = 'failed';
    task.finishedAt = Date.now();
    task.process = undefined;
    notifyTaskUpdate(task);
    void persistAgentTasks().catch(() => undefined);
  });
  child.on('close', (code, signal) => {
    task.exitCode = code;
    task.signal = signal;
    if (task.status === 'running') {
      task.status = signal === 'SIGTERM' || signal === 'SIGKILL'
        ? 'cancelled'
        : code === 0 ? 'completed' : 'failed';
    }
    task.finishedAt ??= Date.now();
    task.process = undefined;
    notifyTaskUpdate(task);
    if (task.timeout) clearTimeout(task.timeout);
    task.timeout = undefined;
    void persistAgentTasks().catch(() => undefined);
  });

  if (options.timeout_ms && options.timeout_ms > 0) {
    const timeout = Math.min(3_600_000, Math.max(5_000, options.timeout_ms));
    task.timeout = setTimeout(() => {
      if (task.status !== 'running') return;
      task.status = 'timed_out';
      task.finishedAt = Date.now();
      const child = task.process;
      if (child) {
        signalAgentProcess(child, 'SIGTERM');
        const killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) signalAgentProcess(child, 'SIGKILL');
        }, 2500);
        killTimer.unref();
      }
      task.timeout = undefined;
      notifyTaskUpdate(task);
      void persistAgentTasks().catch(() => undefined);
    }, timeout);
    task.timeout.unref();
  }

  return publicTask(task);
}

export function getAgentTask(taskId: string): Record<string, unknown> | undefined {
  const task = tasks.get(taskId);
  return task ? publicTask(task, true) : undefined;
}

export function listAgentTasks(): Array<Record<string, unknown>> {
  return [...tasks.values()]
    .sort((a, b) => b.startedAt - a.startedAt)
    .map((task) => publicTask(task));
}

export function cancelAgentTask(taskId: string): boolean {
  const task = tasks.get(taskId);
  if (!task || task.status !== 'running' || !task.process) return false;
  task.status = 'cancelled';
  task.finishedAt = Date.now();
  const child = task.process;
  signalAgentProcess(child, 'SIGTERM');
  task.process = undefined;
  const killTimer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) signalAgentProcess(child, 'SIGKILL');
  }, 2500);
  killTimer.unref();
  if (task.timeout) clearTimeout(task.timeout);
  task.timeout = undefined;
  notifyTaskUpdate(task);
  void persistAgentTasks().catch(() => undefined);
  return true;
}

export async function startAgentReviewTool(args: StartAgentReviewOptions): Promise<ServerResult> {
  try {
    const task = await startAgentReview(args);
    return {
      content: [{
        type: 'text',
        text: `Started read-only ${args.provider} review. Task ID: ${task.taskId}. Poll get_agent_task for output. This task cannot edit project files.`,
      }],
      structuredContent: task,
    };
  } catch (error) {
    return {
      content: [{ type: 'text', text: `Could not start agent review: ${error instanceof Error ? error.message : String(error)}` }],
      isError: true,
    };
  }
}

export async function getAgentTaskTool(args: { taskId: string }): Promise<ServerResult> {
  await ensureTasksLoaded();
  const task = getAgentTask(args.taskId);
  return task
    ? { content: [{ type: 'text', text: JSON.stringify(task, null, 2) }], structuredContent: task }
    : { content: [{ type: 'text', text: `No agent task found with ID ${args.taskId}.` }], isError: true };
}

export async function listAgentTasksTool(): Promise<ServerResult> {
  await ensureTasksLoaded();
  const result = { tasks: listAgentTasks(), maxConcurrent: maxConcurrentAgents(), active: activeTaskCount() };
  return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result };
}

export async function cancelAgentTaskTool(args: { taskId: string }): Promise<ServerResult> {
  await ensureTasksLoaded();
  const cancelled = cancelAgentTask(args.taskId);
  return cancelled
    ? { content: [{ type: 'text', text: `Cancellation requested for agent task ${args.taskId}.` }] }
    : { content: [{ type: 'text', text: `Agent task ${args.taskId} was not running or does not exist.` }], isError: true };
}
