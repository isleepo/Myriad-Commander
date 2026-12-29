#!/usr/bin/env node
import process from 'node:process';
import { createTerminalResizeHandler, uiChoice, uiFooter, uiHeader, uiRule, uiStatus, uiWidth } from './theme.js';

import readline from 'node:readline';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const ESC = '\x1b[';
const color = process.env.NO_COLOR === undefined && process.env.FORCE_COLOR !== '0';
const reset = color ? '\x1b[0m' : '';
const bold = color ? '\x1b[1m' : '';
const dim = color ? '\x1b[2m' : '';
const cyan = color ? '\x1b[36m' : '';
const yellow = color ? '\x1b[33m' : '';

type MenuItem = { label: string; detail: string; action: () => Promise<void> | void; disabled?: boolean };

function fit(value: string, width: number): string {
  return value.length > width ? value.slice(0, Math.max(0, width - 1)) + '…' : value.padEnd(width);
}

class MainMenu {
  private selected = 0;
  private status = 'Choose a section';
  private busy = false;
  private mcRunning = false;
  private pendingSelectionFrom = -1;
  private selectionRenderScheduled = false;
  private readonly resizeHandler = createTerminalResizeHandler(() => this.render());
  private readonly items: MenuItem[];

  constructor() {
    this.items = [
      { label: 'Checking MC…', detail: 'Checking whether the background service is already running', action: () => this.startMc(), disabled: true },
      { label: 'Nexus — GPT Chats', detail: 'Switch between independent ChatGPT sessions and message them', action: () => this.launchUi('nexus.js') },
      { label: 'External Agents', detail: 'View optional Claude, Codex, Gemini and OpenCode integrations', action: () => this.launchUi('external-agents.js') },
      { label: 'Tools', detail: 'View status, logs, restart or stop MC', action: () => this.launchUi('tools.js') },
      { label: 'Settings', detail: 'Configuration is managed through MC settings tools', action: () => { this.status = 'Use the MC configuration tools to change settings.'; this.render(); } },
      { label: 'Exit', detail: 'Close this menu without stopping MC', action: () => this.stop() },
    ];
  }

  async start(): Promise<void> {
    if (!process.stdin.isTTY || !process.stdout.isTTY || typeof process.stdin.setRawMode !== 'function') {
      throw new Error('The MC main menu needs an interactive terminal. Run mcmd from a terminal.');
    }
    readline.emitKeypressEvents(process.stdin);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on('keypress', (str: string, key: readline.Key) => void this.onKeypress(str, key));
    process.stdout.on('resize', this.resizeHandler.handle);
    process.stdout.write(ESC + '?1049h' + ESC + '?25l');
    process.once('SIGTERM', () => this.stop());
    process.once('SIGINT', () => this.stop());
    this.render();
    void this.refreshMcState().then(() => this.render()).catch((error) => {
      this.items[0].label = 'Start MC';
      this.items[0].disabled = false;
      this.status = 'Could not check MC status: ' + (error instanceof Error ? error.message : String(error));
      this.render();
    });
  }

  private stop(): void {
    this.resizeHandler.cancel();
    if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') process.stdin.setRawMode(false);
    process.stdout.write(ESC + '?25h' + ESC + '?1049l');
    process.exit(0);
  }

  private async onKeypress(str: string, key: readline.Key): Promise<void> {
    if (this.busy) return;
    if ((key.ctrl && key.name === 'c') || key.name === 'q' || str === 'q') return this.stop();
    const previous = this.selected;
    if (key.name === 'up' || key.name === 'k') this.selected = Math.max(0, this.selected - 1);
    else if (key.name === 'down' || key.name === 'j') this.selected = Math.min(this.items.length - 1, this.selected + 1);
    else if (key.name === 'return' || key.name === 'enter') {
      const item = this.items[this.selected];
      if (item.disabled) {
        this.status = 'MC is already running. Start MC is disabled.';
      } else {
        this.busy = true;
        try { await item.action(); }
        finally { this.busy = false; }
      }
      this.render();
      return;
    }
    if (previous !== this.selected) {
      if (this.pendingSelectionFrom < 0) this.pendingSelectionFrom = previous;
      if (!this.selectionRenderScheduled) {
        this.selectionRenderScheduled = true;
        setImmediate(() => {
          const from = this.pendingSelectionFrom;
          this.pendingSelectionFrom = -1;
          this.selectionRenderScheduled = false;
          if (from >= 0 && from !== this.selected) this.renderSelection(from);
        });
      }
    }
  }

  private async refreshMcState(): Promise<void> {
    const executable = process.env.MYRIAD_MCMD_EXECUTABLE;
    if (executable) {
      this.mcRunning = await new Promise<boolean>((resolve) => {
        const child = spawn(executable, ['status'], { stdio: ['ignore', 'ignore', 'ignore'] });
        child.once('error', () => resolve(false));
        child.once('close', (code) => resolve(code === 0));
      });
    } else {
      const stateDir = path.join(process.env.HOME || process.env.USERPROFILE || '', '.myriad-commander');
      const isRunning = async (name: string): Promise<boolean> => {
        try {
          const raw = await readFile(path.join(stateDir, name), 'utf8');
          const pid = Number.parseInt(raw.trim(), 10);
          if (!Number.isSafeInteger(pid) || pid <= 1) return false;
          try {
            process.kill(pid, 0);
            return true;
          } catch (error) {
            return (error as NodeJS.ErrnoException).code === 'EPERM';
          }
        } catch {
          return false;
        }
      };
      const [server, relay, supervisor] = await Promise.all([
        isRunning('http-mcp.pid'),
        isRunning('relay-agent.pid'),
        isRunning('supervisor.pid'),
      ]);
      this.mcRunning = server && relay && supervisor;
    }
    this.items[0].label = this.mcRunning ? 'MC is already running' : 'Start MC';
    this.items[0].detail = this.mcRunning
      ? 'MC service is active. No action needed.'
      : 'Start the background MC service';
    this.items[0].disabled = this.mcRunning;
  }

  private async startMc(): Promise<void> {
    if (this.mcRunning) {
      this.status = 'MC is already running.';
      return;
    }
    this.status = 'Starting MC…';
    this.render();
    const script = path.join(process.env.HOME || '', 'Myriad_Commander', 'scripts', 'termux', 'mcmd');
    const shell = process.env.PREFIX ? path.join(process.env.PREFIX, 'bin', 'bash') : 'bash';
    const executable = process.env.MYRIAD_MCMD_EXECUTABLE;
    await new Promise<void>((resolve) => {
      const child = executable
        ? spawn(executable, ['start'], { stdio: 'ignore' })
        : spawn(shell, [script, 'start'], { stdio: 'ignore' });
      child.once('error', (error) => { this.status = 'Could not start MC: ' + error.message; resolve(); });
      child.once('close', (code) => { this.status = code === 0 ? 'MC start command finished.' : 'MC start failed (exit ' + code + ').'; resolve(); });
    });
    await this.refreshMcState();
    if (this.mcRunning) this.status = 'MC is running.';
    else if (this.status === 'MC start command finished.') this.status = 'MC did not reach a healthy running state. Check Tools → MC Status or logs.';
  }

  private launchUi(file: string): Promise<void> {
    this.restoreTerminal();
    const entry = fileURLToPath(new URL('./' + file, import.meta.url));
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [entry], { stdio: 'inherit' });
      let resumed = false;
      const resume = () => { if (resumed) return; resumed = true; this.reenter(); resolve(); };
      child.once('exit', resume);
      child.once('error', (error) => { this.status = error.message; resume(); });
    });
  }

  private restoreTerminal(): void {
    process.stdout.off('resize', this.resizeHandler.handle);
    this.resizeHandler.cancel();
    if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') process.stdin.setRawMode(false);
    process.stdin.pause();
    process.stdout.write(ESC + '?25h' + ESC + '?1049l');
  }

  private reenter(): void {
    if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== 'function') return process.exit(0);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdout.on('resize', this.resizeHandler.handle);
    process.stdout.write(ESC + '?1049h' + ESC + '?25l');
    this.render();
  }


  private itemRow(index: number): string {
    const width = uiWidth(100);
    const item = this.items[index];
    const active = index === this.selected;
    const label = width < 32 ? item.label.replace('Nexus — GPT Chats', 'Nexus').replace('External Agents', 'Agents') : item.label;
    const icons: Record<string, string> = {
      'Start MC': '▶',
      'Checking MC…': '◌',
      'MC is already running': '●',
      'Nexus — GPT Chats': '◈',
      'External Agents': '◇',
      Tools: '⚙',
      Settings: '⚑',
      Exit: '×',
    };
    const state = item.label === 'MC is already running' ? '  · ACTIVE' : '';
    return uiChoice((icons[item.label] || '·') + '  ' + label + state, active, width, item.detail);
}

  private detailRow(index: number): string {
    if (index !== this.selected) return '';
    const width = Math.max(16, Math.min(process.stdout.columns || 80, 100));
    return `    ${dim}${fit(this.items[index].detail, width - 7)}${reset}`;
  }

  private renderSelection(previous: number): void {
    const compact = (process.stdout.rows || 24) < 24;
    const startRow = compact ? 8 : 9;
    const stride = compact ? 1 : 2;
    const writeAt = (row: number, value: string) => `${ESC}${row};1H${ESC}2K${value}`;
    const updates = [
      writeAt(startRow + previous * stride, this.itemRow(previous)),
      writeAt(startRow + this.selected * stride, this.itemRow(this.selected)),
    ];
    if (!compact) {
      updates.push(
        writeAt(startRow + previous * stride + 1, this.detailRow(previous)),
        writeAt(startRow + this.selected * stride + 1, this.detailRow(this.selected)),
      );
    }
    process.stdout.write(updates.join(''));
  }

  private render(): void {
    const width = uiWidth(100);
    const rows = process.stdout.rows || 24;
    const compact = rows < 24;
    const tiny = rows < 18;
    const lines = [
      ...uiHeader('Command Deck', 'Local-first development environment', width),
      ...(!compact ? [uiStatus('Select a workspace or service', width)] : []),
      uiRule(width - 4),
      ...this.items.flatMap((item, index) => [
        this.itemRow(index),
        ...(!compact ? [this.detailRow(index)] : []),
      ]),
    ];
    if (tiny) lines.push('  ↑/↓ navigate   Enter open   q exit');
    else lines.push(...uiFooter('↑/↓ or j/k navigate   Enter open   q exit', width));
    if (!tiny) lines.push(uiStatus(this.status, width, this.mcRunning ? 'success' : 'info'));
    process.stdout.write(ESC + 'H' + '\x1b[2J' + lines.slice(0, Math.max(12, rows)).join('\n'));
  }
}

new MainMenu().start().catch((error) => {
  process.stderr.write(`MC menu failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
