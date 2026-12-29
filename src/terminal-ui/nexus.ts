#!/usr/bin/env node
import process from 'node:process';
import { createTerminalResizeHandler, uiChoice, uiFooter, uiHeader, uiRule, uiSection, uiStatus, uiWidth } from './theme.js';

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  getNexusConversation,
  listNexusSessions,
  requestNexusStop,
  requestNexusPause,
  requestNexusResume,
  sendNexusOperatorMessage,
  type NexusMessage,
  type NexusSession,
} from '../nexus/store.js';

const ESC = '\x1b[';
const color = process.env.NO_COLOR === undefined && process.env.FORCE_COLOR !== '0';
const reset = color ? '\x1b[0m' : '';
const dim = color ? '\x1b[2m' : '';
const bold = color ? '\x1b[1m' : '';
const cyan = color ? '\x1b[96m' : '';
const green = color ? '\x1b[92m' : '';
const red = color ? '\x1b[91m' : '';
const yellow = color ? '\x1b[93m' : '';
const white = color ? '\x1b[97m' : '';
const border = color ? '\x1b[90m' : '';
function stateColor(session: NexusSession): string {
  if (session.stopRequest) return red;
  if (session.state === 'working') return green;
  if (session.state === 'paused' || session.state === 'waiting') return yellow;
  return white;
}

function fit(value: string, width: number): string {
  const clean = value.replace(/[\r\t]/g, ' ');
  return clean.length > width ? clean.slice(0, Math.max(0, width - 1)) + '…' : clean.padEnd(width);
}
function wrap(value: string, width: number): string[] {
  const limit = Math.max(1, width);
  const lines: string[] = [];
  for (const raw of value.split('\n')) {
    let line = '';
    for (const word of raw.split(/\s+/).filter(Boolean)) {
      if (!line) line = word;
      else if (line.length + word.length + 1 <= limit) line += ' ' + word;
      else { lines.push(line); line = word; }
      while (line.length > limit) { lines.push(line.slice(0, limit)); line = line.slice(limit); }
    }
    lines.push(line);
  }
  return lines.length ? lines : [''];
}
function ago(timestamp: number): string {
  const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (seconds < 60) return seconds + 's ago';
  if (seconds < 3600) return Math.floor(seconds / 60) + 'm ago';
  return Math.floor(seconds / 3600) + 'h ago';
}
const timeFormatter = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
function time(timestamp: number): string {
  return timeFormatter.format(new Date(timestamp));
}
function stateLabel(session: NexusSession): string {
  const active = Date.now() - session.lastSeenAt < 90000;
  const state = session.stopRequest ? 'stopping (' + session.stopRequest.mode + ')' : session.state;
  return state + (active ? '' : ' · last seen ' + ago(session.lastSeenAt));
}

class NexusUI {
  private sessions: NexusSession[] = [];
  private messages: NexusMessage[] = [];
  private selectedId = '';
  private view: 'list' | 'chat' = 'list';
  private prompt = '';
  private cursor = 0;
  private composing = false;
  private confirmingStop: 'graceful' | 'now' | null = null;
  private status = 'Loading GPT chat sessions…';
  private hasLoaded = false;
  private busy = false;
  private scroll = 0;
  private listScroll = 0;
  private refreshTimer?: NodeJS.Timeout;
  private readonly resizeHandler = createTerminalResizeHandler(() => this.render());
  private refreshing = false;
  private refreshQueued = false;
  private conversationRequest = 0;
  private conversationUpdatedAt = 0;
  private conversationLoadingKey = '';
  private selectionTimer?: NodeJS.Timeout;
  private refreshError = '';
  private booting = true;
  private bootStep = 0;
  private bootStage = 'Preparing terminal';
  private bootFrame = 0;
  private bootTop = 0;
  private bootTimer?: NodeJS.Timeout;

  async start(): Promise<void> {
    if (!process.stdin.isTTY || !process.stdout.isTTY || typeof process.stdin.setRawMode !== 'function') {
      throw new Error('Nexus needs an interactive terminal. Run it from the MC main menu in Termux.');
    }
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk: string) => void this.onInput(chunk));
    process.stdout.on('resize', this.resizeHandler.handle);
    process.stdout.write(ESC + '?1049h' + ESC + '?25l');
    process.once('SIGTERM', () => this.stop());
    process.once('SIGINT', () => this.stop());
    this.bootTimer = setInterval(() => {
      this.bootFrame = (this.bootFrame + 1) % 4;
      this.renderBootSpinner();
    }, 220);
    this.bootStep = 1;
    this.bootStage = 'Loading chat registry';
    this.renderBoot();
    this.refreshTimer = setInterval(() => void this.refresh(true), 2500);
    await this.refresh();
  }

  private async launchSection(section: 'tools' | 'external-agents'): Promise<void> {
    if (this.busy || this.composing) return;
    const entry = fileURLToPath(new URL('./' + section + '.js', import.meta.url));
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    process.stdout.off('resize', this.resizeHandler.handle);
    this.resizeHandler.cancel();
    if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') process.stdin.setRawMode(false);
    process.stdin.pause();
    process.stdout.write(ESC + '?25h' + ESC + '?1049l');
    await new Promise<void>((resolve) => {
      const child = spawn(process.execPath, [entry], { stdio: 'inherit' });
      let resumed = false;
      const resume = () => {
        if (resumed) return;
        resumed = true;
        if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== 'function') {
          this.stop();
          return;
        }
        process.stdin.setRawMode(true);
        process.stdin.resume();
        process.stdout.on('resize', this.resizeHandler.handle);
        process.stdout.write(ESC + '?1049h' + ESC + '?25l');
        this.status = section === 'tools' ? 'Returned from Tools.' : 'Returned from External Agents.';
        this.render();
        resolve();
      };
      child.once('error', (error) => {
        this.status = 'Could not open ' + section + ': ' + error.message;
        resume();
      });
      child.once('exit', resume);
    });
    this.refreshTimer = setInterval(() => void this.refresh(true), 2500);
    await this.refresh();
  }

  private stop(): void {
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    if (this.bootTimer) clearInterval(this.bootTimer);
    if (this.selectionTimer) clearTimeout(this.selectionTimer);
    this.resizeHandler.cancel();
    if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') process.stdin.setRawMode(false);
    process.stdout.write(ESC + '?25h' + ESC + '?1049l');
    process.exit(0);
  }

  private finishBoot(): void {
    if (!this.booting) return;
    this.booting = false;
    if (this.bootTimer) clearInterval(this.bootTimer);
    this.bootTimer = undefined;
  }

  private renderBootSpinner(): void {
    if (!this.booting) return;
    const spinner = ['|', '/', '-', '\\'][this.bootFrame];
    process.stdout.write(`${ESC}${this.bootTop + 6};3H${cyan}${spinner}${reset}`);
  }

  private renderBoot(): void {
    if (!this.booting) return;
    const width = Math.max(16, Math.min(process.stdout.columns || 80, 110));
    const height = Math.max(10, process.stdout.rows || 24);
    const inner = Math.max(12, width - 4);
    const spinner = ['|', '/', '-', '\\'][this.bootFrame];
    const lines = [
      '',
      '',
      `  ${bold}${cyan}N E X U S${reset}`,
      `  ${dim}MYRIAD COMMANDER · MULTI-CHAT${reset}`,
      '',
      `  ${cyan}${spinner}${reset}  ${bold}${this.bootStage}${reset}`,
      '',
      `  ${this.bootStep >= 1 ? cyan + '[OK]' + reset : dim + '[..]' + reset}  Terminal prepared`,
      `  ${this.bootStep >= 2 ? cyan + '[OK]' + reset : dim + '[..]' + reset}  Chat registry loaded`,
      `  ${this.bootStep >= 3 ? cyan + '[OK]' + reset : dim + '[..]' + reset}  Recent messages ready`,
      '',
      `  ${dim}${'─'.repeat(Math.max(4, inner - 2))}${reset}`,
      `  ${dim}Loading only what Nexus needs. One moment.${reset}`,
    ];
    const top = Math.max(0, Math.floor((height - lines.length) / 2));
    this.bootTop = top;
    const safeLine = (line: string) => {
      const plain = line.replace(/\x1b\[[0-9;]*m/g, '');
      return plain.length > width ? fit(plain, width) : line;
    };
    process.stdout.write(ESC + 'H' + ESC + '2J' + '\n'.repeat(top) + lines.map(safeLine).join('\n'));
  }

  private selected(): NexusSession | undefined {
    return this.sessions.find((session) => session.id === this.selectedId);
  }

  private async refresh(skipIfBusy = false): Promise<void> {
    if (this.refreshing) {
      if (!skipIfBusy) this.refreshQueued = true;
      return;
    }
    this.refreshing = true;
    let shouldRender = !skipIfBusy;
    const previousSessions = JSON.stringify(this.sessions);
    const previousSelectedId = this.selectedId;
    const previousStatus = this.status;
    try {
      this.sessions = await listNexusSessions();
      if (this.refreshError) {
        if (this.status === this.refreshError) this.status = 'Nexus connection restored.';
        this.refreshError = '';
      }
      if (!this.sessions.some((session) => session.id === this.selectedId)) this.selectedId = this.sessions[0]?.id || '';
      if (!this.sessions.length) this.status = 'No GPT chats registered. Register one from a ChatGPT conversation.';
      else if (!this.hasLoaded || this.status === 'No GPT chats registered. Register one from a ChatGPT conversation.') this.status = 'Ready · select a chat, then press m to message it.';
      this.hasLoaded = true;
      const selected = this.selected();
      if (this.booting) {
        this.bootStep = 2;
        this.bootStage = selected ? 'Loading recent messages' : 'Nexus ready';
        this.renderBoot();
      }
      const conversationKey = selected ? `${selected.id}:${selected.updatedAt}` : '';
      if (!selected || (selected.updatedAt !== this.conversationUpdatedAt && conversationKey !== this.conversationLoadingKey)) void this.refreshConversation();
      if (previousSessions !== JSON.stringify(this.sessions) || previousSelectedId !== this.selectedId || previousStatus !== this.status) shouldRender = true;
    } catch (error) {
      this.refreshError = error instanceof Error ? error.message : String(error);
      this.status = this.refreshError;
      this.finishBoot();
      if (previousStatus !== this.status) shouldRender = true;
    } finally {
      this.refreshing = false;
      if (shouldRender) this.render();
      if (this.refreshQueued) {
        this.refreshQueued = false;
        void this.refresh();
      }
    }
  }

  private async refreshConversation(): Promise<void> {
    const request = ++this.conversationRequest;
    const sessionId = this.selectedId;
    if (!sessionId) {
      this.messages = [];
      this.conversationUpdatedAt = 0;
      this.conversationLoadingKey = '';
      this.bootStep = 3;
      this.finishBoot();
      this.render();
      return;
    }
    const sessionUpdatedAt = this.selected()?.updatedAt ?? 0;
    const conversationKey = `${sessionId}:${sessionUpdatedAt}`;
    this.conversationLoadingKey = conversationKey;
    try {
      const messages = await getNexusConversation(sessionId, 100);
      if (request === this.conversationRequest && sessionId === this.selectedId) {
        this.messages = messages;
        this.conversationUpdatedAt = sessionUpdatedAt;
      }
    } catch (error) {
      if (request === this.conversationRequest) {
        this.refreshError = error instanceof Error ? error.message : String(error);
        this.status = this.refreshError;
      }
    }
    if (this.conversationLoadingKey === conversationKey) this.conversationLoadingKey = '';
    if (request === this.conversationRequest) {
      this.bootStep = 3;
      this.finishBoot();
      this.render();
    }
  }

  private async onInput(chunk: string): Promise<void> {
    if (chunk.includes('\u0003')) return this.stop();
    if (this.booting) return;
    if (this.composing) {
      this.editPrompt(chunk);
      this.render();
      return;
    }
    if (chunk.length > 1 && !chunk.startsWith('\u001b')) {
      for (const character of chunk) await this.onInput(character);
      return;
    }
    if (chunk.startsWith('\u001b') && chunk.length > 1) {
      const sequences = chunk.match(/\u001b\[[0-9;]*[A-Za-z~]/g);
      if (sequences && sequences.length > 1 && sequences.join('') === chunk) {
        for (const sequence of sequences) await this.onInput(sequence);
        return;
      }
    }
    if (this.confirmingStop) {
      if (this.busy) return;
      if (chunk.toLowerCase() === 'y') {
        const session = this.selected();
        if (session) {
          this.busy = true;
          try {
            await requestNexusStop({ sessionId: session.id, mode: this.confirmingStop });
            this.status = this.confirmingStop === 'now' ? 'Urgent stop requested. Cancellation is subject to safe operation boundaries.' : 'Graceful stop requested.';
          } catch (error) { this.status = error instanceof Error ? error.message : String(error); }
          finally { this.busy = false; }
        }
      } else this.status = 'Stop request cancelled.';
      this.confirmingStop = null;
      await this.refresh();
      return;
    }
    if (chunk === '\r' || chunk === '\n') {
      if (this.view === 'list' && this.selected()) { this.view = 'chat'; this.scroll = 0; return this.render(); }
      return;
    }
    if (chunk === 'q' || chunk === '\u001b' || chunk === 'b') {
      if (this.view === 'chat') { this.view = 'list'; this.scroll = 0; return this.render(); }
      return this.stop();
    }
    if (chunk === 't') return this.launchSection('tools');
    if (chunk === 'e') return this.launchSection('external-agents');
    if (chunk.includes('\x1b[A') || chunk === 'k') return this.select(-1);
    if (chunk.includes('\x1b[B') || chunk === 'j') return this.select(1);
    if (chunk.includes('\x1b[5~') || chunk === '[') { this.scroll += 5; return this.render(); }
    if (chunk.includes('\x1b[6~') || chunk === ']') { this.scroll = Math.max(0, this.scroll - 5); return this.render(); }
    if (chunk === 'm') return this.beginMessage();
    if (chunk === 'p' || chunk === 'u') return this.requestControl(chunk === 'p' ? 'pause' : 'resume');
    if (chunk === 's' || chunk === 'x') {
      const session = this.selected();
      if (!session) { this.status = 'Select a session first.'; return this.render(); }
      this.confirmingStop = chunk === 's' ? 'graceful' : 'now';
      this.status = chunk === 's' ? 'Request graceful stop for ' + session.displayName + '? Press y to confirm.' : 'Request urgent stop for ' + session.displayName + '? Press y to confirm.';
      return this.render();
    }
    if (chunk === 'r') return this.refresh();
  }

  private select(direction: number): void {
    if (!this.sessions.length) return;
    const index = Math.max(0, this.sessions.findIndex((session) => session.id === this.selectedId));
    const next = Math.max(0, Math.min(this.sessions.length - 1, index + direction));
    // Ignore repeated navigation at either end. A no-op key must not clear the
    // conversation, reload it from disk, or repaint the entire terminal.
    if (next === index) return;
    this.selectedId = this.sessions[next].id;
    this.scroll = 0;
    this.conversationUpdatedAt = 0;
    this.conversationLoadingKey = '';
    this.messages = [];
    // Coalesce rapid key-repeat bursts: only load the conversation for the
    // final selected chat instead of issuing one disk read per intermediate key.
    if (this.selectionTimer) clearTimeout(this.selectionTimer);
    this.selectionTimer = setTimeout(() => {
      this.selectionTimer = undefined;
      const selected = this.selected();
      const conversationKey = selected ? `${selected.id}:${selected.updatedAt}` : '';
      if (this.conversationLoadingKey !== conversationKey) void this.refreshConversation();
      this.render();
    }, 35);
  }

  private beginMessage(): void {
    if (this.busy) { this.status = 'Another Nexus action is still in progress.'; return this.render(); }
    if (!this.selected()) { this.status = 'No GPT session selected.'; return this.render(); }
    this.composing = true;
    this.prompt = '';
    this.cursor = 0;
    this.status = 'Message will go only to ' + this.selected()!.displayName + '.';
    this.render();
  }

  private editPrompt(chunk: string): void {
    if (chunk === '\r' || chunk === '\n') {
      const value = this.prompt.trim();
      this.composing = false;
      this.prompt = '';
      this.cursor = 0;
      if (value) void this.sendMessage(value);
      else this.status = 'Message cancelled.';
      return;
    }
    if (chunk === '\u001b') { this.composing = false; this.prompt = ''; this.status = 'Message cancelled.'; return; }
    if (chunk === '\u007f' || chunk === '\b') {
      if (this.cursor > 0) { const chars = Array.from(this.prompt); chars.splice(this.cursor - 1, 1); this.prompt = chars.join(''); this.cursor--; }
      return;
    }
    if (chunk === '\x1b[D') { this.cursor = Math.max(0, this.cursor - 1); return; }
    if (chunk === '\x1b[C') { this.cursor = Math.min(Array.from(this.prompt).length, this.cursor + 1); return; }
    if (chunk === '\x1b[H' || chunk === '\u0001') { this.cursor = 0; return; }
    if (chunk === '\x1b[F' || chunk === '\u0005') { this.cursor = Array.from(this.prompt).length; return; }
    if (!chunk.includes('\x1b') && !chunk.includes('\r') && !chunk.includes('\n')) {
      const inserted = Array.from(chunk).filter((char) => char >= ' ' && char !== '\u007f');
      const chars = Array.from(this.prompt);
      chars.splice(this.cursor, 0, ...inserted);
      this.prompt = chars.join('');
      this.cursor += inserted.length;
    }
  }

  private async requestControl(action: 'pause' | 'resume'): Promise<void> {
    const session = this.selected();
    if (!session) { this.status = 'Select a session first.'; return this.render(); }
    if (this.busy) { this.status = 'Another Nexus action is still in progress.'; return this.render(); }
    this.busy = true;
    try {
      if (action === 'pause') await requestNexusPause(session.id);
      else await requestNexusResume(session.id);
      this.status = action === 'pause'
        ? 'Pause requested. The chat will pause at its next safe checkpoint.'
        : 'Resume requested. The chat will resume when it checks its inbox.';
    } catch (error) { this.status = error instanceof Error ? error.message : String(error); }
    finally { this.busy = false; await this.refresh(); }
  }

  private async sendMessage(text: string): Promise<void> {
    const session = this.selected();
    if (!session || this.busy) return;
    this.busy = true;
    this.scroll = 0;
    this.status = 'Sending direct message to ' + session.displayName + '…';
    this.render();
    try {
      await sendNexusOperatorMessage({ to: session.id, text });
      this.status = text.trim().toLowerCase() === 'mcmd stop work'
        ? 'Graceful stop requested. The agent should finish its current task and stop before starting another.'
        : 'Message queued for the recipient’s next inbox check. Their current work is not interrupted.';
    } catch (error) { this.status = error instanceof Error ? error.message : String(error); }
    finally { this.busy = false; await this.refresh(); }
  }

  private renderChat(): void {
    const width = uiWidth(110);
    const height = Math.max(12, process.stdout.rows || 24);
    const session = this.selected();
    const compact = height <= 30;
    const narrow = width < 36;
    const ultraNarrow = width < 24;
    const lines: string[] = [
      ...uiHeader(session?.displayName || 'Chat Workspace', 'Nexus  /  independent GPT session', width),
    ];
    if (!session) {
      lines.push(uiStatus('This chat is no longer available.', width, 'warning'), '  Press b to return to the chat list.');
    } else {
      lines.push(uiSection('Session status', width));
      lines.push(uiStatus(stateLabel(session), width, session.stopRequest ? 'danger' : session.pauseRequest || session.state === 'paused' ? 'warning' : session.state === 'working' ? 'success' : 'info'));
      const field = (label: string, value?: string) => {
        if (value) lines.push(...wrap(label + '  ' + value, width - 4).map((part) => '  ' + part));
      };
      if (!compact) {
        field('Role', session.role);
        field('Project', session.project);
        field('Activity', session.activity);
        field('Task', session.task);
        if (session.checkpoint) field('Checkpoint', session.checkpoint.summary);
      } else if (!ultraNarrow) field('Activity', session.activity);
      if (session.stopRequest) lines.push(uiStatus('STOP ' + session.stopRequest.mode.toUpperCase() + ' REQUESTED', width, 'danger'));
      else if (session.pauseRequest) lines.push(uiStatus('PAUSE REQUESTED', width, 'warning'));
      else if (session.resumeRequest) lines.push(uiStatus('RESUME REQUESTED', width, 'success'));
      lines.push('', uiSection('Conversation', width));
      const controls = this.composing
        ? ['WRITE MESSAGE', '› ' + this.prompt, 'Enter send · Esc cancel']
        : ultraNarrow
          ? ['m Msg p Pause', 'u Resume bBack', 's Stop xUrgent']
          : narrow
            ? ['m Msg  p Pause', 'u Resume  b Back', 's Stop  x Urgent']
            : compact
              ? ['m Message   p Pause   u Resume', 's Stop      x Urgent  b Back']
              : ['m Message   p Pause   u Resume   s Graceful stop   x Urgent stop', 'PgUp/PgDn history   b Back to chats'];
      const renderedControls = controls.flatMap((control) => wrap(control, width - 2).map((part) => '  ' + part));
      const footerRows = renderedControls.length + 4;
      const availableRows = Math.max(1, height - lines.length - footerRows);
      const end = Math.max(0, this.messages.length - this.scroll);
      const blocks: string[][] = [];
      let usedRows = 0;
      for (let index = end - 1; index >= 0; index--) {
        const message = this.messages[index];
        const sender = message.from === 'user' ? 'YOU' : message.from === session.id ? session.displayName : 'OTHER CHAT';
        const delivery = message.to === 'user' ? 'SENT' : message.readAt ? 'READ' : message.deliveredAt ? 'DELIVERED' : 'QUEUED';
        const senderColor = message.from === 'user' ? green : cyan;
        const meta = sender + '  ' + time(message.createdAt) + ' · ' + delivery;
        const block = [
          ...wrap(meta, width - 4).map((part) => '  ' + bold + senderColor + part + reset),
          ...wrap(message.text, width - 8).map((part) => '    ' + white + part + reset),
          '',
        ];
        if (usedRows + block.length > availableRows) {
          if (!blocks.length && availableRows > 0) blocks.push(block.slice(0, availableRows));
          break;
        }
        blocks.push(block);
        usedRows += block.length;
      }
      if (!blocks.length) lines.push(...wrap('No messages yet.', width - 4).slice(0, availableRows).map((part) => '  ' + part));
      else for (const block of blocks.reverse()) lines.push(...block);
      lines.push(...uiFooter('Controls', width), ...renderedControls, uiStatus(this.status, width));
    }
    process.stdout.write(ESC + '\x1b[2J' + lines.slice(0, height).join('\n'));
  }

  private render(): void {
    if (this.view === 'chat') return this.renderChat();
    if (this.booting) return this.renderBoot();
    const width = uiWidth(110);
    const height = Math.max(14, process.stdout.rows || 24);
    const session = this.selected();
    const listWidth = width >= 86 ? 29 : Math.max(12, width - 8);
    const bodyRows = Math.max(5, height - 13);
    const visibleSessionCount = width >= 86 ? Math.max(1, bodyRows - 1) : 3;
    const selectedIndex = this.sessions.findIndex((item) => item.id === this.selectedId);
    const maxListScroll = Math.max(0, this.sessions.length - visibleSessionCount);
    this.listScroll = Math.max(0, Math.min(this.listScroll, maxListScroll));
    if (selectedIndex >= 0) {
      if (selectedIndex < this.listScroll) this.listScroll = selectedIndex;
      else if (selectedIndex >= this.listScroll + visibleSessionCount) this.listScroll = selectedIndex - visibleSessionCount + 1;
    }
    const listLines = this.sessions.slice(this.listScroll, this.listScroll + visibleSessionCount).map((item) => {
      const marker = item.stopRequest ? 'STOP' : item.state === 'working' ? 'LIVE' : item.state === 'waiting' ? 'WAIT' : item.state === 'paused' ? 'PAUSE' : 'IDLE';
      const unread = item.unreadCount > 0 ? '  +' + item.unreadCount : '';
      return uiChoice(item.displayName + '  ' + marker + unread, item.id === this.selectedId, width >= 86 ? listWidth : width);
    });
    if (!listLines.length) listLines.push('  No registered GPT chats');
    const details: string[] = [];
    if (!session) details.push('No GPT sessions yet.', 'Register a chat through the Nexus tools to see it here.');
    else {
      details.push(uiStatus(stateLabel(session), width, session.stopRequest ? 'danger' : session.pauseRequest || session.state === 'paused' ? 'warning' : session.state === 'working' ? 'success' : 'info'));
      if (session.role) details.push('Role       ' + session.role);
      if (session.project) details.push('Project    ' + session.project);
      if (session.activity) details.push('Activity   ' + session.activity);
      if (session.task) details.push('Task       ' + session.task);
      if (session.checkpoint) details.push('Checkpoint ' + session.checkpoint.summary);
      if (session.stopRequest) details.push('STOP ' + session.stopRequest.mode.toUpperCase() + ' requested');
      if (session.pauseRequest) details.push('PAUSE requested');
      if (session.resumeRequest) details.push('RESUME requested');
      details.push('', 'RECENT MESSAGES');
      const messageEnd = Math.max(0, this.messages.length - this.scroll);
      const recent = this.messages.slice(Math.max(0, messageEnd - Math.max(1, bodyRows - 7)), messageEnd);
      if (!recent.length) details.push('No messages in this view.');
      for (const message of recent) {
        const sender = message.from === 'user' ? 'YOU' : message.from === session.id ? 'CHAT' : 'OTHER';
        const delivery = message.to === 'user' ? 'sent' : message.readAt ? 'read' : message.deliveredAt ? 'delivered' : 'queued';
        details.push(sender + '  ' + time(message.createdAt) + ' · ' + delivery);
        details.push(...wrap(message.text, width >= 86 ? width - listWidth - 13 : width - 8));
      }
    }
    details.splice(bodyRows);
    const lines = [
      ...uiHeader('Nexus', 'GPT chat command center  /  background work stays independent', width),
      uiSection('Your chats', width),
    ];
    if (width >= 86) {
      const detailWidth = width - listWidth - 9;
      for (let i = 0; i < Math.max(listLines.length, details.length, bodyRows); i++) {
        const left = (listLines[i] || '').replace(/\x1b\[[0-9;]*m/g, '');
        const right = (details[i] || '').replace(/\x1b\[[0-9;]*m/g, '');
        lines.push('  ' + fit(left, listWidth) + '  │  ' + fit(right, detailWidth));
      }
    } else {
      lines.push(...listLines, '  ' + uiRule(width - 4));
      const renderedDetails = details.flatMap((detail) => {
        const plain = detail.replace(/\x1b\[[0-9;]*m/g, '');
        return wrap(plain, width - 4).map((part) => '  ' + part);
      });
      const detailCapacity = Math.max(0, height - lines.length - 4);
      lines.push(...renderedDetails.slice(0, detailCapacity));
    }
    lines.push(...uiFooter(this.composing ? 'Message › ' + this.prompt + '   Enter send   Esc cancel' : 'Enter open chat   ↑/↓ switch   t Tools   e Agents   q exit', width));
    lines.push(uiStatus(this.status, width));
    process.stdout.write(ESC + 'H\x1b[2J' + lines.slice(0, height).join('\n'));
  }
}

new NexusUI().start().catch((error) => {
  process.stderr.write(`Nexus UI failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
