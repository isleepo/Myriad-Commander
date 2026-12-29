#!/usr/bin/env node
import process from 'node:process';
import { createTerminalResizeHandler, uiChoice, uiFooter, uiHeader, uiPanel, uiRule, uiSection, uiStatus, uiWidth } from './theme.js';

import readline from 'node:readline';
import { spawn } from 'node:child_process';
import path from 'node:path';

const ESC = '\x1b[';
const color = process.env.NO_COLOR === undefined && process.env.FORCE_COLOR !== '0';
const reset = color ? '\x1b[0m' : '';
const dim = color ? '\x1b[2m' : '';
const bold = color ? '\x1b[1m' : '';
const cyan = color ? '\x1b[36m' : '';
const yellow = color ? '\x1b[33m' : '';

type Item = { label: string; detail: string; command?: string; confirm?: boolean };

function wrap(value: string, width: number): string[] {
  const limit = Math.max(1, width);
  const lines: string[] = [];
  let line = '';
  for (const original of value.split(/\s+/)) {
    if (!original) continue;
    const chunks = original.length > limit
      ? Array.from({ length: Math.ceil(original.length / limit) }, (_, index) => original.slice(index * limit, (index + 1) * limit))
      : [original];
    for (const word of chunks) {
      if (!line) line = word;
      else if (line.length + word.length + 1 <= limit) line += ' ' + word;
      else { lines.push(line); line = word; }
    }
  }
  if (line) lines.push(line);
  return lines.length ? lines : [''];
}

class ToolsUI {
  private items: Item[] = [
    { label: 'MC Status', detail: 'Show the MC service status', command: 'status' },
    { label: 'View Logs', detail: 'Show recent MC logs', command: 'logs' },
    { label: 'Restart MC', detail: 'Restart the background MC service', command: 'restart', confirm: true },
    { label: 'Stop MC', detail: 'Stop the background MC service', command: 'stop', confirm: true },
    { label: 'Back', detail: 'Return to the main menu' },
  ];
  private selected = 0;
  private status = 'Choose an operation';
  private output = '';
  private confirming = false;
  private busy = false;
  private renderTimer?: NodeJS.Timeout;
  private pendingSelectionFrom = -1;
  private selectionRenderScheduled = false;
  private readonly resizeHandler = createTerminalResizeHandler(() => {
    if (this.renderTimer) clearTimeout(this.renderTimer);
    this.renderTimer = undefined;
    this.render();
  });

  async start(): Promise<void> {
    if (!process.stdin.isTTY || !process.stdout.isTTY || typeof process.stdin.setRawMode !== 'function') throw new Error('Tools menu needs an interactive terminal.');
    readline.emitKeypressEvents(process.stdin);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on('keypress', (str: string, key: readline.Key) => void this.onKeypress(str, key));
    process.stdout.on('resize', this.resizeHandler.handle);
    process.stdout.write(ESC + '?1049h' + ESC + '?25l');
    process.once('SIGTERM', () => this.stop());
    process.once('SIGINT', () => this.stop());
    this.render();
  }

  private stop(): void {
    if (this.renderTimer) clearTimeout(this.renderTimer);
    this.resizeHandler.cancel();
    if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') process.stdin.setRawMode(false);
    process.stdout.write(ESC + '?25h' + ESC + '?1049l');
    process.exit(0);
  }

  private async onKeypress(str: string, key: readline.Key): Promise<void> {
    if (this.busy) return;
    if ((key.ctrl && key.name === 'c') || key.name === 'q' || key.name === 'escape' || str === 'q') return this.stop();
    if (this.confirming) {
      this.confirming = false;
      if (key.name === 'y' || str.toLowerCase() === 'y') await this.runSelected();
      else { this.status = 'Operation cancelled.'; this.render(); }
      return;
    }
    const previous = this.selected;
    if (key.name === 'up' || key.name === 'k') this.selected = Math.max(0, this.selected - 1);
    else if (key.name === 'down' || key.name === 'j') this.selected = Math.min(this.items.length - 1, this.selected + 1);
    else if (key.name === 'return' || key.name === 'enter') {
      const item = this.items[this.selected];
      if (!item.command) return this.stop();
      if (item.confirm) {
        this.confirming = true;
        this.status = 'Confirm ' + item.label + '? Press y to continue; any other key cancels.';
        this.render();
      } else await this.runSelected();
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

  private async runSelected(): Promise<void> {
    const item = this.items[this.selected];
    if (!item.command) return;
    this.busy = true;
    this.status = 'Running ' + item.label + '…';
    this.output = '';
    this.render();
    const script = path.join(process.env.HOME || '', 'Myriad_Commander', 'scripts', 'termux', 'mcmd');
    const shell = process.env.PREFIX ? path.join(process.env.PREFIX, 'bin', 'bash') : 'bash';
    const executable = process.env.MYRIAD_MCMD_EXECUTABLE;
    await new Promise<void>((resolve) => {
      const child = executable
        ? spawn(executable, [item.command!], { stdio: ['ignore', 'pipe', 'pipe'] })
        : spawn(shell, [script, item.command!], { stdio: ['ignore', 'pipe', 'pipe'] });
      const collect = (chunk: Buffer) => {
        const readable = chunk.toString()
          .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
          .replace(/\r(?!\n)/g, '\n');
        this.output += readable;
        if (this.output.length > 12000) this.output = this.output.slice(-12000);
        this.scheduleRender();
      };
      child.stdout?.on('data', collect);
      child.stderr?.on('data', collect);
      child.on('error', (error) => { this.output += error.message; resolve(); });
      child.on('close', (code) => {
        this.status = item.label + (code === 0 ? ' completed.' : ' exited with code ' + code + '.');
        resolve();
      });
    });
    if (this.renderTimer) clearTimeout(this.renderTimer);
    this.renderTimer = undefined;
    this.busy = false;
    this.render();
  }

  private itemRow(index: number, width = uiWidth(100)): string {
    const item = this.items[index];
    return uiChoice(item.label, index === this.selected, width, item.detail);
}

  private renderSelection(previous: number): void {
    const width = uiWidth(100);
    const writeAt = (row: number, value: string) => `${ESC}${row};1H${ESC}2K${value}`;
    const updates = [
      writeAt(8 + previous, this.itemRow(previous, width)),
      writeAt(8 + this.selected, this.itemRow(this.selected, width)),
    ];
    const detailLines = wrap(this.items[this.selected].detail, width >= 32 ? width - 10 : width - 4).slice(0, 2);
    while (detailLines.length < 2) detailLines.push('');
    if (width >= 32) {
      const panel = uiPanel('Selected action', detailLines, width);
      panel.forEach((line, index) => updates.push(writeAt(14 + index, line)));
      updates.push(writeAt(18, uiStatus(this.status, width, this.confirming ? 'warning' : this.status.includes('completed') ? 'success' : 'info')));
    } else {
      detailLines.forEach((line, index) => updates.push(writeAt(14 + index, '  ' + line)));
      updates.push(writeAt(16, uiStatus(this.status, width, this.confirming ? 'warning' : this.status.includes('completed') ? 'success' : 'info')));
    }
    process.stdout.write(updates.join(''));
  }

  private scheduleRender(): void {
    if (this.renderTimer) return;
    this.renderTimer = setTimeout(() => {
      this.renderTimer = undefined;
      this.render();
    }, 75);
  }

  private render(): void {
    const width = uiWidth(100);
    const compact = (process.stdout.rows || 24) < 24;
    const detail = this.items[this.selected].detail;
    const detailLines = wrap(detail, width >= 32 ? width - 10 : width - 4).slice(0, 2);
    while (detailLines.length < 2) detailLines.push('');
    const lines = [
      ...uiHeader('Operations', 'Service health, diagnostics and lifecycle controls', width),
      uiSection('Available actions', width),
      ...this.items.map((item, index) => this.itemRow(index, width)),
      '',
      ...(width >= 32
        ? uiPanel('Selected action', detailLines, width)
        : detailLines.map((line) => '  ' + line)),
    ];
    lines.push(uiStatus(this.status, width, this.confirming ? 'warning' : this.status.includes('completed') ? 'success' : 'info'));
    if (this.output) {
      lines.push('', uiSection('Command output', width));
      const outputLines = this.output.split(/\r?\n/).filter(Boolean)
        .flatMap((line) => wrap(line, width - 6).map((part) => '  ' + part));
      lines.push(...outputLines.slice(compact ? -2 : -6));
    }
    lines.push(...uiFooter('↑/↓ navigate   Enter run   y confirm   q back', width));
    process.stdout.write(ESC + 'H\x1b[2J' + lines.slice(0, Math.max(12, process.stdout.rows || 24)).join('\n'));
  }
}

new ToolsUI().start().catch((error) => {
  process.stderr.write(`Tools menu failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
