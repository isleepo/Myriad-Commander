#!/usr/bin/env node
import process from 'node:process';
import { createTerminalResizeHandler, uiChoice, uiFooter, uiHeader, uiSection, uiStatus, uiWidth } from './theme.js';

import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ESC = '\x1b[';
const color = process.env.NO_COLOR === undefined && process.env.FORCE_COLOR !== '0';
const reset = color ? '\x1b[0m' : '';
const dim = color ? '\x1b[2m' : '';
const bold = color ? '\x1b[1m' : '';
const cyan = color ? '\x1b[36m' : '';
const green = color ? '\x1b[32m' : '';
const yellow = '\x1b[33m';

function wrap(value: string, width: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of value.split(/\s+/)) {
    if (!word) continue;
    if (!line) line = word;
    else if (line.length + word.length + 1 <= width) line += ' ' + word;
    else { lines.push(line); line = word; }
  }
  if (line) lines.push(line);
  return lines.length ? lines : [''];
}

async function listAgentAvailability(): Promise<Array<Record<string, unknown>>> {
  const runtimes = [
    { id: 'claude-code', command: 'claude', description: 'Anthropic Claude Code CLI' },
    { id: 'codex', command: 'codex', description: 'OpenAI Codex CLI' },
    { id: 'gemini-cli', command: 'gemini', description: 'Google Gemini CLI' },
    { id: 'opencode', command: 'opencode', description: 'OpenCode multi-provider CLI' },
  ];
  const directories = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const extensions = process.platform === 'win32'
    ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';')
    : [''];
  return Promise.all(runtimes.map(async (runtime) => {
    for (const directory of directories) {
      for (const extension of extensions) {
        try {
          await access(path.join(directory, runtime.command + extension), constants.X_OK);
          return { ...runtime, available: true };
        } catch {
          // Continue through PATH; missing candidates are expected.
        }
      }
    }
    return { ...runtime, available: false, reason: 'CLI not found on PATH.' };
  }));
}

class ExternalAgentsUI {
  private agents: Array<Record<string, unknown>> = [
    { id: 'claude-code', command: 'claude', description: 'Anthropic Claude Code CLI', available: false, reason: 'Checking…' },
    { id: 'codex', command: 'codex', description: 'OpenAI Codex CLI', available: false, reason: 'Checking…' },
    { id: 'gemini-cli', command: 'gemini', description: 'Google Gemini CLI', available: false, reason: 'Checking…' },
    { id: 'opencode', command: 'opencode', description: 'OpenCode multi-provider CLI', available: false, reason: 'Checking…' },
  ];
  private selected = 0;
  private status = 'Checking local agent CLIs…';
  private checkingAgents = false;
  private busy = false;
  private readonly resizeHandler = createTerminalResizeHandler(() => this.render());

  async start(): Promise<void> {
    if (!process.stdin.isTTY || !process.stdout.isTTY || typeof process.stdin.setRawMode !== 'function') throw new Error('External Agents needs an interactive Termux terminal.');
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk: string) => void this.onInput(chunk));
    process.stdout.on('resize', this.resizeHandler.handle);
    process.stdout.write(ESC + '?1049h' + ESC + '?25l');
    process.once('SIGTERM', () => this.stop());
    process.once('SIGINT', () => this.stop());
    void this.refreshAgents();
  }

private async refreshAgents(): Promise<void> {
    if (this.checkingAgents) return;
    this.checkingAgents = true;
    this.status = 'Checking local executable paths…';
    this.render();
    try {
      this.agents = await listAgentAvailability();
      this.status = 'Executable availability only; versions, authentication and quotas are not checked.';
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.status = 'Agent discovery failed: ' + reason;
      this.agents = this.agents.map((agent) => ({ ...agent, reason }));
    } finally {
      this.checkingAgents = false;
      this.render();
    }
  }

  private stop(): void {
    this.resizeHandler.cancel();
    if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') process.stdin.setRawMode(false);
    process.stdout.write(ESC + '?25h' + ESC + '?1049l');
    process.exit(0);
  }

  private async onInput(chunk: string): Promise<void> {
    if (chunk.includes('\u0003') || chunk === 'q' || chunk === '\u001b') return this.stop();
    if (this.busy) return;
    const previous = this.selected;
    if (chunk.includes('\x1b[A') || chunk === 'k') this.selected = Math.max(0, this.selected - 1);
    else if (chunk.includes('\x1b[B') || chunk === 'j') this.selected = Math.min(this.agents.length, this.selected + 1);
    else if (chunk === 'r') {
      if (this.checkingAgents) return;
      void this.refreshAgents();
      return;
    } else if (chunk === '\r' || chunk === '\n') {
      if (this.checkingAgents) {
        this.status = 'Agent checks are still running; you can keep browsing.';
      } else {
        const agent = this.agents[this.selected];
        if (!agent) return this.stop();
        if (!agent.available) this.status = String(agent.reason || 'This CLI is not installed or could not be started.');
        else {
          this.busy = true;
          try {
            if (agent.id === 'opencode') await this.launchOpenCode();
            else await this.launchAgent(String(agent.command || ''));
          } finally { this.busy = false; }
        }
      }
    }
    if (previous !== this.selected || chunk === '\r' || chunk === '\n') this.render();
  }

  private launchAgent(command: string): Promise<void> {
    if (!command) { this.status = 'No launch command is available for this provider.'; return Promise.resolve(); }
    this.restoreTerminal();
    return new Promise((resolve) => {
      const child = spawn(command, [], { stdio: 'inherit', cwd: process.cwd() });
      let resumed = false;
      const resume = () => {
        if (resumed) return;
        resumed = true;
        if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== 'function') { process.exit(0); return; }
        process.stdin.setRawMode(true);
        process.stdout.on('resize', this.resizeHandler.handle);
        process.stdout.write(ESC + '?1049h' + ESC + '?25l');
        this.status = command + ' session closed.';
        this.render();
        resolve();
      };
      child.once('exit', resume);
      child.once('error', (error) => { this.status = error.message; resume(); });
    });
  }

  private launchOpenCode(): Promise<void> {
    this.restoreTerminal();
    const entry = fileURLToPath(new URL('./index.js', import.meta.url));
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [entry], { stdio: 'inherit' });
      let resumed = false;
      const resume = () => {
        if (resumed) return;
        resumed = true;
        if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== 'function') { process.exit(0); return; }
        process.stdin.setRawMode(true);
        process.stdout.on('resize', this.resizeHandler.handle);
        process.stdout.write(ESC + '?1049h' + ESC + '?25l');
        this.render();
        resolve();
      };
      child.once('exit', resume);
      child.once('error', (error) => { this.status = error.message; resume(); });
    });
  }

  private restoreTerminal(): void {
    process.stdout.off('resize', this.resizeHandler.handle);
    this.resizeHandler.cancel();
    if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') process.stdin.setRawMode(false);
    process.stdout.write(ESC + '?25h' + ESC + '?1049l');
  }

  private render(): void {
    const width = uiWidth(100);
    const compact = (process.stdout.rows || 24) < 22;
    const lines = [
      ...uiHeader('Agent Dock', 'Optional coding runtimes · GPT multi-chat remains primary', width),
      uiSection('Installed runtimes', width),
    ];
    for (let index = 0; index < this.agents.length; index++) {
      const agent = this.agents[index];
      const selected = index === this.selected;
      const available = agent.available === true;
      const labels: Record<string, string> = { 'claude-code': 'Claude Code', codex: 'OpenAI Codex', 'gemini-cli': 'Gemini CLI', opencode: 'OpenCode' };
      const label = labels[String(agent.id)] || String(agent.id || 'agent');
      const state = this.checkingAgents ? 'CHECKING' : available ? 'AVAILABLE' : 'NOT FOUND';
      lines.push(uiChoice(label + '  [' + state + ']', selected, width, String(agent.description || '')));
      if (selected) {
        lines.push(uiStatus(this.checkingAgents ? 'Checking executable path…' : available ? 'Executable detected' : 'Executable not detected', width, this.checkingAgents ? 'warning' : available ? 'success' : 'warning'));
        if (!compact) {
          lines.push('    ' + String(agent.description || '').slice(0, width - 8));
          const detail = typeof agent.version === 'string' ? agent.version : String(agent.reason || '');
          if (detail) lines.push('    ' + detail.slice(0, width - 8));
        }
      }
      if (!compact) lines.push('');
    }
    lines.push(uiChoice('Back', this.selected === this.agents.length, width));
    if (compact) lines.push('  ↑/↓ select   Enter launch   r refresh   q back');
    else lines.push(...uiFooter('↑/↓ navigate   Enter launch   r refresh   q back', width));
    lines.push(uiStatus(this.status, width, this.status.includes('failed') ? 'warning' : 'info'));
    process.stdout.write(ESC + 'H\x1b[2J' + lines.slice(0, Math.max(12, process.stdout.rows || 24)).join('\n'));
  }
}

new ExternalAgentsUI().start().catch((error) => {
  process.stderr.write(`External Agents UI failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
