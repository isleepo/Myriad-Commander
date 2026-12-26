import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ServerResult } from '../types.js';

const execFileAsync = promisify(execFile);
const AGENT_RUNTIMES = [
  { id: 'claude-code', command: 'claude', versionArgs: ['--version'], description: 'Anthropic Claude Code CLI' },
  { id: 'codex', command: 'codex', versionArgs: ['--version'], description: 'OpenAI Codex CLI' },
  { id: 'gemini-cli', command: 'gemini', versionArgs: ['--version'], description: 'Google Gemini CLI' },
  { id: 'opencode', command: 'opencode', versionArgs: ['--version'], description: 'OpenCode multi-provider CLI' },
] as const;

export async function listAgentRuntimes(): Promise<Array<Record<string, unknown>>> {
  return Promise.all(AGENT_RUNTIMES.map(async (runtime) => {
    try {
      const result = await execFileAsync(runtime.command, runtime.versionArgs, {
        timeout: 8000,
        maxBuffer: 8 * 1024,
        windowsHide: true,
      });
      return {
        id: runtime.id,
        command: runtime.command,
        description: runtime.description,
        available: true,
        version: result.stdout.trim().split(String.fromCharCode(10))[0] || result.stderr.trim().split(String.fromCharCode(10))[0] || 'unknown',
        authentication: 'not checked',
      };
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      return {
        id: runtime.id,
        command: runtime.command,
        description: runtime.description,
        available: false,
        reason: err.code === 'ENOENT' ? 'CLI not found on PATH.' : (error as Error & { killed?: boolean }).killed ? 'Version check timed out.' : 'CLI could not be started.',
        authentication: 'not checked',
      };
    }
  }));
}

export async function listAgentRuntimesTool(): Promise<ServerResult> {
  const agents = await listAgentRuntimes();
  return {
    content: [{
      type: 'text',
      text: JSON.stringify({
        agents,
        note: 'Discovery only: no prompts were sent and no provider usage was consumed. Provider authentication and quotas are not checked.',
      }, null, 2),
    }],
  };
}
