#!/usr/bin/env node
import process from 'node:process';
import path from 'node:path';
import {
  cancelOpenCodeSession,
  createOpenCodeSession,
  getOpenCodeSession,
  listOpenCodeSessions,
  onOpenCodeSessionUpdate,
  sendOpenCodeMessage,
  setOpenCodeAutoApprove,
  type OpenCodeUIEvent,
  type OpenCodeUISession,
} from './opencode-sessions.js';

const ESC = '\x1b[';
const reset = '\x1b[0m';
const dim = '\x1b[2m';
const bold = '\x1b[1m';
const cyan = '\x1b[36m';
const green = '\x1b[32m';
const yellow = '\x1b[33m';
const red = '\x1b[31m';
const magenta = '\x1b[35m';

function parseArgs(args: string[]): { root: string } {
  const index = args.indexOf('--root');
  return { root: path.resolve(index >= 0 ? args[index + 1] || process.cwd() : process.cwd()) };
}
function clean(value: string): string {
  return value.replace(/\x1b\[[0-9;]*m/g, '').replace(/[\r\t]+/g, ' ');
}
function wrap(value: string, width: number): string[] {
  const output: string[] = [];
  for (const raw of value.split('\n')) {
    let line = '';
    for (const word of raw.split(/\s+/)) {
      if (!word) continue;
      if (!line) line = word;
      else if (line.length + word.length + 1 <= width) line += ' ' + word;
      else { output.push(line); line = word; }
      while (line.length > width) { output.push(line.slice(0, width)); line = line.slice(width); }
    }
    output.push(line);
  }
  return output.length ? output : [''];
}
function fit(value: string, width: number): string {
  const text = clean(value);
  return text.length > width ? text.slice(0, Math.max(0, width - 1)) + '…' : text.padEnd(width);
}
function border(width: number, left: string, fill: string, right: string): string {
  return left + fill.repeat(Math.max(0, width - 2)) + right;
}
function timeLabel(value: number): string {
  return new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

class MyriadTerminalUI {
  private root: string;
  private sessions: OpenCodeUISession[] = [];
  private selectedId = '';
  private mode: 'output' | 'thoughts' | 'tools' = 'output';
  private inputMode: 'message' | null = null;
  private prompt = '';
  private cursor = 0;
  private status = 'Ready';
  private busy = false;
  private scroll = 0;
  private scheduled = false;
  private unsubscribe?: () => void;

  constructor(root: string) { this.root = root; }

  async start(): Promise<void> {
    if (!process.stdin.isTTY || !process.stdout.isTTY || typeof process.stdin.setRawMode !== 'function') {
      throw new Error('The MC UI needs an interactive terminal. Run it directly in Termux with: mcmd ui');
    }
    this.refresh();
    this.unsubscribe = onOpenCodeSessionUpdate(() => this.scheduleRender());
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk: string) => this.onInput(chunk));
    process.stdout.on('resize', () => this.render());
    process.stdout.write(ESC + '?1049h' + ESC + '?25l');
    process.once('SIGTERM', () => this.stop());
    process.once('SIGINT', () => this.stop());
    this.render();
  }

  private stop(): void {
    this.unsubscribe?.();
    if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') process.stdin.setRawMode(false);
    process.stdout.write(ESC + '?25h' + ESC + '?1049l');
    process.exit(0);
  }

  private async refresh(): Promise<void> {
    this.sessions = await listOpenCodeSessions(this.root);
    if (!this.selectedId && this.sessions.length) this.selectedId = this.sessions[0].id;
    if (this.selectedId && !this.sessions.some((session) => session.id === this.selectedId)) {
      this.selectedId = this.sessions[0]?.id || '';
    }
    this.render();
  }

  private scheduleRender(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    setTimeout(() => {
      this.scheduled = false;
      void this.refresh();
    }, 60);
  }

  private selected(): OpenCodeUISession | undefined {
    return this.selectedId ? this.sessions.find((session) => session.id === this.selectedId) : undefined;
  }

  private onInput(chunk: string): void {
    if (chunk.includes('\u0003')) return this.stop();
    if (this.inputMode) {
      this.editPrompt(chunk);
      this.render();
      return;
    }
    if (chunk.includes('\x1b[A') || chunk === 'k') return this.select(-1);
    if (chunk.includes('\x1b[B') || chunk === 'j') return this.select(1);
    if (chunk.includes('\x1b[5~') || chunk === '[') { this.scroll += 8; return this.render(); }
    if (chunk.includes('\x1b[6~') || chunk === ']') { this.scroll = Math.max(0, this.scroll - 8); return this.render(); }
    if (chunk === 'q') return this.stop();
    if (chunk === 'n') { void this.createConversation(); return; }
    if (chunk === 'm') this.beginPrompt();
    else if (chunk === 't') this.mode = this.mode === 'thoughts' ? 'output' : 'thoughts';
    else if (chunk === 'o') this.mode = 'output';
    else if (chunk === 'l') this.mode = 'tools';
    else if (chunk === 'a') void this.toggleAutoApprove();
    else if (chunk === 'x') void this.cancelSelected();
    else if (chunk === 'r') void this.refresh();
    this.render();
  }

  private editPrompt(chunk: string): void {
    if (chunk === '\r' || chunk === '\n') {
      const value = this.prompt.trim();
      this.inputMode = null;
      this.prompt = '';
      this.cursor = 0;
      if (value) void this.sendMessage(value);
      else this.status = 'Prompt cancelled';
      return;
    }
    if (chunk === '\u001b') {
      this.inputMode = null;
      this.prompt = '';
      this.status = 'Prompt cancelled';
      return;
    }
    if (chunk === '\u007f' || chunk === '\b') {
      if (this.cursor > 0) {
        const chars = Array.from(this.prompt);
        chars.splice(this.cursor - 1, 1);
        this.prompt = chars.join('');
        this.cursor--;
      }
      return;
    }
    if (chunk === '\u001b[D') { this.cursor = Math.max(0, this.cursor - 1); return; }
    if (chunk === '\u001b[C') { this.cursor = Math.min(Array.from(this.prompt).length, this.cursor + 1); return; }
    if (chunk === '\u001b[H' || chunk === '\u0001') { this.cursor = 0; return; }
    if (chunk === '\u001b[F' || chunk === '\u0005') { this.cursor = Array.from(this.prompt).length; return; }
    if (chunk === '\u0015') { this.prompt = ''; this.cursor = 0; return; }
    if (!chunk.includes('\u001b') && !chunk.includes('\r') && !chunk.includes('\n')) {
      const inserted = Array.from(chunk).filter((char) => char >= ' ' && char !== '\u007f');
      if (inserted.length) {
        const chars = Array.from(this.prompt);
        chars.splice(this.cursor, 0, ...inserted);
        this.prompt = chars.join('');
        this.cursor += inserted.length;
      }
    }
  }

  private beginPrompt(): void {
    if (!this.selected()) { this.status = 'Create a conversation first (n).'; return; }
    if (this.busy || this.selected()?.status === 'running') {
      this.status = 'Wait for the current response to finish.';
      return;
    }
    this.inputMode = 'message';
    this.prompt = '';
    this.cursor = 0;
    this.status = 'Message this OpenCode conversation';
    this.render();
  }

  private async createConversation(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.status = 'Creating OpenCode conversation…';
    try {
      const session = await createOpenCodeSession(this.root, false);
      this.selectedId = session.id;
      this.sessions = await listOpenCodeSessions(this.root);
      this.scroll = 0;
      this.status = 'Conversation ready · auto-approval OFF · press a to change, m to message';
    } catch (error) {
      this.status = error instanceof Error ? error.message : String(error);
    } finally {
      this.busy = false;
      await this.refresh();
    }
  }

  private async sendMessage(prompt: string): Promise<void> {
    if (!this.selectedId) return;
    await this.runMessage(this.selectedId, prompt);
  }

  private async runMessage(id: string, prompt: string): Promise<void> {
    this.busy = true;
    this.scroll = 0;
    this.status = 'OpenCode is working…';
    this.render();
    try {
      await sendOpenCodeMessage(id, prompt);
      this.status = 'Message sent to OpenCode';
    } catch (error) {
      this.status = error instanceof Error ? error.message : String(error);
    } finally {
      this.busy = false;
      await this.refresh();
    }
  }

  private async toggleAutoApprove(): Promise<void> {
    const session = this.selected();
    if (!session) { this.status = 'Create a conversation first.'; return; }
    try {
      await setOpenCodeAutoApprove(session.id, !session.autoApprove);
      this.status = session.autoApprove
        ? 'Auto-approval disabled · tool permissions may be denied in headless mode'
        : 'AUTO-APPROVAL ENABLED · OpenCode may execute tools and modify files without asking';
      await this.refresh();
    } catch (error) {
      this.status = error instanceof Error ? error.message : String(error);
    }
  }

  private async cancelSelected(): Promise<void> {
    const session = this.selected();
    if (!session || session.status !== 'running') {
      this.status = 'No running response to cancel.';
      return;
    }
    this.status = await cancelOpenCodeSession(session.id) ? 'Cancellation requested' : 'Could not cancel this response';
    this.render();
  }

  private select(direction: number): void {
    if (!this.sessions.length) return;
    const index = Math.max(0, this.sessions.findIndex((session) => session.id === this.selectedId));
    const next = Math.max(0, Math.min(this.sessions.length - 1, index + direction));
    this.selectedId = this.sessions[next].id;
    this.scroll = 0;
    this.render();
  }

  private visibleEvents(session: OpenCodeUISession): OpenCodeUIEvent[] {
    return session.events.filter((event) => {
      if (this.mode === 'thoughts') return event.kind === 'reasoning';
      if (this.mode === 'tools') return event.kind === 'tool' || event.kind === 'status' || event.kind === 'error';
      return event.kind !== 'reasoning';
    });
  }

  private render(): void {
    const width = Math.max(44, process.stdout.columns || 80);
    const height = Math.max(14, process.stdout.rows || 24);
    const sidebarWidth = width >= 84 ? (width >= 112 ? 25 : 21) : 0;
    const mainWidth = width - (sidebarWidth ? sidebarWidth + 1 : 0);
    const bodyHeight = height - 5;
    const session = this.selected();
    const lines: string[] = [];
    lines.push(`${bold}${cyan} MYRIAD COMMANDER${reset} ${dim}· OpenCode workspace${reset}`);
    lines.push(`${dim} ${this.root}${reset}`);
    if (sidebarWidth) {
      const side = this.renderSidebar(sidebarWidth, bodyHeight);
      const main = this.renderMain(mainWidth, bodyHeight, session);
      for (let i = 0; i < bodyHeight; i++) lines.push((side[i] || ' '.repeat(sidebarWidth)) + '│' + (main[i] || ' '.repeat(mainWidth)));
    } else lines.push(...this.renderMain(width, bodyHeight, session));
    const approval = session?.autoApprove ? `${red}AUTO-APPROVE ON${reset}` : `${green}approval-safe default${reset}`;
    lines.push(` ${dim}Session:${reset} ${session ? session.title : 'none'}  ${dim}·${reset} ${approval}`);
    const promptChars = Array.from(this.prompt);
    const promptWidth = Math.max(8, width - 12);
    const promptStart = Math.max(0, Math.min(promptChars.length, this.cursor - promptWidth + 1));
    const promptVisible = promptChars.slice(promptStart, promptStart + promptWidth).join('');
    const cursorOffset = Math.max(0, Math.min(promptVisible.length, this.cursor - promptStart));
    const promptWithCursor = promptVisible.slice(0, cursorOffset) + '▏' + promptVisible.slice(cursorOffset);
    const promptLine = this.inputMode
      ? `${yellow}Message › ${reset}${promptWithCursor}`
      : `${dim}n new  m message  t thoughts  o output  l tools  a approvals  ↑↓ sessions  PgUp/PgDn scroll  x cancel  q quit${reset}`;
    lines.push(fit(promptLine, width));
    lines.push(fit(this.status, width));
    process.stdout.write(ESC + 'H' + ESC + '2J' + lines.slice(0, height).join('\n'));
  }

  private renderSidebar(width: number, height: number): string[] {
    const inner = width - 2;
    const lines = [border(width, '┌', '─', '┐'), `│${fit(' CONVERSATIONS', inner)}│`];
    if (!this.sessions.length) lines.push(`│${fit(' No conversations yet', inner)}│`);
    for (const session of this.sessions) {
      const active = session.id === this.selectedId;
      const status = session.status === 'running' ? '●' : session.status === 'failed' ? '!' : '○';
      lines.push(`│${fit((active ? '› ' : '  ') + status + ' ' + session.title, inner)}│`);
    }
    while (lines.length < height - 1) lines.push(`│${fit('', inner)}│`);
    lines.push(border(width, '└', '─', '┘'));
    return lines.slice(0, height);
  }

  private renderMain(width: number, height: number, session?: OpenCodeUISession): string[] {
    const inner = width - 2;
    const title = this.mode === 'thoughts' ? 'THOUGHTS / REASONING' : this.mode === 'tools' ? 'TOOL ACTIVITY' : 'CONVERSATION';
    const lines = [border(width, '┌', '─', '┐'), `│${fit(' ' + title + (session ? ' · ' + session.status.toUpperCase() : ''), inner)}│`];
    if (!session) {
      lines.push(`│${fit(' Start here: press n and send your first prompt.', inner)}│`);
      lines.push(`│${fit('This uses OpenCode build agent in your current project.', inner)}│`);
    } else {
      const events = this.visibleEvents(session);
      const rendered: string[] = [];
      rendered.push(`${dim}OpenCode session: ${session.opencodeSessionId || 'starting…'}${reset}`);
      rendered.push(`${dim}Workspace: ${session.root}${reset}`);
      rendered.push('');
      if (this.mode === 'thoughts' && !events.length) {
        rendered.push('No reasoning blocks received yet.');
        rendered.push('OpenCode must emit them for this provider/model.');
        rendered.push('The --thinking flag is enabled for every turn.');
      } else if (!events.length) rendered.push(session.status === 'running' ? 'Waiting for model output…' : 'No messages yet.');
      else {
        for (const event of events) {
          const label = event.kind === 'user' ? 'YOU' : event.kind === 'reasoning' ? 'THINKING' : event.kind === 'tool' ? 'TOOL' : event.kind === 'error' ? 'ERROR' : event.kind === 'status' ? 'STATUS' : 'OPENCODE';
          rendered.push(`[${timeLabel(event.at)}] ${label}`);
          for (const line of wrap(event.text, Math.max(12, inner - 3))) rendered.push(line);
          rendered.push('');
        }
      }
      const maxContent = Math.max(1, height - 4);
      const end = Math.max(0, rendered.length - this.scroll);
      const start = Math.max(0, end - maxContent);
      for (const line of rendered.slice(start, end)) lines.push(`│${fit(line, inner)}│`);
    }
    while (lines.length < height - 1) lines.push(`│${fit('', inner)}│`);
    lines.push(border(width, '└', '─', '┘'));
    return lines.slice(0, height);
  }
}

async function main(): Promise<void> {
  const ui = new MyriadTerminalUI(parseArgs(process.argv.slice(2)).root);
  await ui.start();
}
main().catch((error) => {
  process.stderr.write(`Myriad Commander UI failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
