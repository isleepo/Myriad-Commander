import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ServerResult } from '../types.js';
import { resolveProjectRoot } from './project-intelligence.js';

const execFileAsync = promisify(execFile);
const PYTHON = process.env.MYRIAD_PYTHON || 'python';
const MAX_BUFFER = 512 * 1024;

async function runPython(script: string, args: string[], cwd: string, timeout = 20_000): Promise<string> {
  const { stdout, stderr } = await execFileAsync(PYTHON, [script, ...args], {
    cwd,
    timeout,
    maxBuffer: MAX_BUFFER,
    windowsHide: true,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
  });
  return [stdout.trim(), stderr.trim()].filter(Boolean).join('\n');
}

function result(text: string, isError = false): ServerResult {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
}

async function memoryRoot(requested?: string): Promise<string> {
  return resolveProjectRoot(requested?.trim() || path.join(os.homedir(), 'project_memory'));
}

export interface ResearchMemoryOptions {
  action: 'query' | 'stats' | 'refresh';
  question?: string;
  limit?: number;
  root?: string;
}

/** Query curated memory notes or inspect/refresh the local FTS5 index. */
export async function researchMemoryTool(args: ResearchMemoryOptions): Promise<ServerResult> {
  try {
    if (args.action === 'query' && !args.question?.trim()) {
      return result('A non-empty question is required for action=query.', true);
    }
    const root = await memoryRoot(args.root);
    const script = path.join(root, 'research', 'research_acceleration', 'research_packet.py');
    const subcommand = args.action;
    const commandArgs: string[] = [subcommand];
    if (subcommand === 'query') commandArgs.push(args.question!.trim());
    if (subcommand === 'query' || subcommand === 'stats') {
      commandArgs.push('--limit', String(Math.max(1, Math.min(30, Math.floor(args.limit ?? 6)))));
    }
    return result(await runPython(script, commandArgs, root));
  } catch (error) {
    return result(`Research memory operation failed: ${error instanceof Error ? error.message : String(error)}`, true);
  }
}

export interface ResearchSourceBatchOptions {
  root: string;
  paths: string[];
  find?: string[];
  symbols?: string[];
  maxLines?: number;
}

/** Collect bounded evidence from explicit source paths; never crawls directories. */
export async function researchSourceBatchTool(args: ResearchSourceBatchOptions): Promise<ServerResult> {
  try {
    const root = await resolveProjectRoot(args.root);
    if (!args.paths.length) return result('At least one explicit source path is required.', true);
    if (!(args.find?.length) && !(args.symbols?.length)) {
      return result('Supply at least one exact find term or Python symbol.', true);
    }
    const script = path.join(await memoryRoot(), 'research', 'research_acceleration', 'source_batch.py');
    const commandArgs = ['--root', root, '--max-lines', String(Math.max(10, Math.min(300, Math.floor(args.maxLines ?? 100))))];
    for (const item of args.paths) commandArgs.push('--path', item);
    for (const item of args.find ?? []) commandArgs.push('--find', item);
    for (const item of args.symbols ?? []) commandArgs.push('--symbol', item);
    return result(await runPython(script, commandArgs, root));
  } catch (error) {
    return result(`Source evidence batch failed: ${error instanceof Error ? error.message : String(error)}`, true);
  }
}

export interface ResearchValidateOptions {
  root?: string;
}

/** Run both toolkit and root-memory integrity validators and report each result. */
export async function researchValidateTool(args: ResearchValidateOptions = {}): Promise<ServerResult> {
  try {
    const root = await memoryRoot(args.root);
    const toolkitValidator = path.join(root, 'research', 'research_acceleration', 'validate_research.py');
    const memoryValidator = path.join(root, 'scripts', 'validate_memory.py');
    const [toolkit, memory] = await Promise.all([
      runPython(toolkitValidator, [], root),
      runPython(memoryValidator, [], root),
    ]);
    const failed = /"status":\s*"failed"|checks_failed[^0-9]*[1-9]|Traceback/.test(toolkit + memory);
    return result(JSON.stringify({
      status: failed ? 'failed' : 'passed',
      toolkit_validation: toolkit,
      memory_validation: memory,
    }, null, 2), failed);
  } catch (error) {
    return result(`Research validation failed: ${error instanceof Error ? error.message : String(error)}`, true);
  }
}
