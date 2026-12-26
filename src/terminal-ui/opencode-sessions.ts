import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { writeFileAtomic } from '../utils/atomic-write.js';

export type OpenCodeEventKind = 'user' | 'text' | 'reasoning' | 'tool' | 'status' | 'error';
export interface OpenCodeUIEvent {
  id: string;
  kind: OpenCodeEventKind;
  text: string;
  at: number;
}
export interface OpenCodeUISession {
  id: string;
  opencodeSessionId?: string;
  title: string;
  root: string;
  status: 'idle' | 'running' | 'failed' | 'cancelled';
  createdAt: number;
  updatedAt: number;
  autoApprove: boolean;
  events: OpenCodeUIEvent[];
  lastExitCode?: number | null;
}

const SESSION_FILE = path.join(os.homedir(), '.myriad-commander', 'opencode-ui-sessions.json');
const MAX_SESSIONS = 30;
const MAX_EVENTS = 500;
const sessions = new Map<string, OpenCodeUISession>();
const children = new Map<string, ChildProcess>();
const updates = new EventEmitter();
let loaded: Promise<void> | undefined;
let writes: Promise<void> = Promise.resolve();

process.once('exit', () => {
  for (const child of children.values()) {
    if (child.pid && process.platform !== 'win32') {
      try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); }
    } else child.kill('SIGTERM');
  }
});

export function onOpenCodeSessionUpdate(listener: (sessionId: string) => void): () => void {
  updates.on('update', listener);
  return () => updates.off('update', listener);
}
function notify(session: OpenCodeUISession): void { updates.emit('update', session.id); }
function addEvent(session: OpenCodeUISession, kind: OpenCodeEventKind, text: string): void {
  if (!text.trim()) return;
  session.events.push({ id: randomUUID(), kind, text, at: Date.now() });
  if (session.events.length > MAX_EVENTS) session.events.splice(0, session.events.length - MAX_EVENTS);
  session.updatedAt = Date.now();
  notify(session);
  void persist();
}
async function ensureLoaded(): Promise<void> {
  if (!loaded) loaded = (async () => {
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(SESSION_FILE, 'utf8'));
      if (!Array.isArray(parsed)) return;
      for (const item of parsed.slice(-MAX_SESSIONS)) {
        if (!item || typeof item.id !== 'string' || typeof item.root !== 'string') continue;
        const session = item as OpenCodeUISession;
        if (session.status === 'running') session.status = 'idle';
        if (!Array.isArray(session.events)) session.events = [];
        sessions.set(session.id, session);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        await fs.rename(SESSION_FILE, SESSION_FILE + '.corrupt-' + Date.now()).catch(() => undefined);
      }
    }
  })();
  await loaded;
}
async function persist(): Promise<void> {
  const snapshot = [...sessions.values()].sort((a,b) => a.createdAt-b.createdAt).slice(-MAX_SESSIONS);
  const write = writes.catch(() => undefined).then(async () => {
    await fs.mkdir(path.dirname(SESSION_FILE), { recursive: true });
    await writeFileAtomic(SESSION_FILE, JSON.stringify(snapshot, null, 2), { encoding: 'utf8', mode: 0o600 });
  });
  writes = write;
  await write;
}
export async function listOpenCodeSessions(root?: string): Promise<OpenCodeUISession[]> {
  await ensureLoaded();
  return [...sessions.values()]
    .filter((session) => !root || session.root === root)
    .sort((a,b) => b.updatedAt-a.updatedAt);
}
export async function getOpenCodeSession(id: string): Promise<OpenCodeUISession | undefined> {
  await ensureLoaded();
  return sessions.get(id);
}
export async function createOpenCodeSession(root: string, autoApprove = false): Promise<OpenCodeUISession> {
  await ensureLoaded();
  const session: OpenCodeUISession = {
    id: randomUUID(), title: 'New conversation', root, status: 'idle',
    createdAt: Date.now(), updatedAt: Date.now(), autoApprove, events: [],
  };
  sessions.set(session.id, session);
  while (sessions.size > MAX_SESSIONS) {
    const oldest = [...sessions.values()].filter((entry) => entry.status !== 'running').sort((a,b) => a.updatedAt-b.updatedAt)[0];
    if (!oldest) break;
    sessions.delete(oldest.id);
  }
  await persist();
  notify(session);
  return session;
}
function decodeOpenCodeLine(line: string): { sessionId?: string; events: Array<{kind: OpenCodeEventKind; text: string}> } {
  let value: Record<string, unknown>;
  try { value = JSON.parse(line) as Record<string, unknown>; } catch { return { events: [{kind:'status', text:line}] }; }
  const part = value.part && typeof value.part === 'object' ? value.part as Record<string, unknown> : {};
  const state = part.state && typeof part.state === 'object' ? part.state as Record<string, unknown> : {};
  const sessionId = typeof value.sessionID === 'string' ? value.sessionID
    : typeof value.sessionId === 'string' ? value.sessionId : undefined;
  const type = typeof value.type === 'string' ? value.type.toLowerCase() : '';
  const result: Array<{kind: OpenCodeEventKind; text: string}> = [];
  if (type === 'reasoning') {
    if (typeof part.text === 'string') result.push({kind:'reasoning', text:part.text});
  } else if (type === 'text') {
    if (typeof part.text === 'string') result.push({kind:'text', text:part.text});
  } else if (type === 'tool_use') {
    const tool = typeof part.tool === 'string' ? part.tool : 'tool';
    const title = typeof state.title === 'string' ? state.title : '';
    const input = state.input && typeof state.input === 'object' ? JSON.stringify(state.input) : '';
    const output = typeof state.output === 'string' ? state.output : '';
    const detail = [title, input, output].filter(Boolean).join('\n');
    result.push({kind:'tool', text:tool + (detail ? '\n' + detail : '')});
  } else if (type === 'step_start') {
    result.push({kind:'status', text:'Thinking / working…'});
  } else if (type === 'step_finish') {
    const reason = typeof part.reason === 'string' ? part.reason : 'step finished';
    const tokens = part.tokens && typeof part.tokens === 'object' ? part.tokens as Record<string, unknown> : {};
    const output = typeof tokens.output === 'number' ? tokens.output : undefined;
    result.push({kind:'status', text:reason + (output !== undefined ? ' · ' + output + ' output tokens' : '')});
  } else if (type === 'error') {
    const error = value.error && typeof value.error === 'object' ? value.error as Record<string, unknown> : {};
    result.push({kind:'error', text:typeof error.message === 'string' ? error.message : JSON.stringify(value.error ?? value)});
  } else if (type === 'retry') {
    result.push({kind:'status', text:'Retrying after provider error…'});
  } else if (type === 'background_wait') {
    result.push({kind:'status', text:'Waiting for background process…'});
  }
  return { sessionId, events: result };
}
export function parseOpenCodeJsonLine(line: string): { sessionId?: string; events: Array<{kind: OpenCodeEventKind; text: string}> } {
  return decodeOpenCodeLine(line);
}
export function buildOpenCodeArgs(session: Pick<OpenCodeUISession, 'opencodeSessionId' | 'title' | 'autoApprove'>, prompt: string): string[] {
  const args = ['run', '--format', 'json', '--thinking', '--agent', 'build'];
  if (session.opencodeSessionId) args.push('--session', session.opencodeSessionId);
  else args.push('--title', session.title);
  if (session.autoApprove) args.push('--auto');
  args.push(prompt);
  return args;
}

export async function sendOpenCodeMessage(sessionId: string, prompt: string): Promise<OpenCodeUISession> {
  await ensureLoaded();
  const session = sessions.get(sessionId);
  if (!session) throw new Error('OpenCode session not found.');
  if (session.status === 'running' || children.has(sessionId)) throw new Error('This conversation is already running.');
  const message = prompt.trim();
  if (!message) throw new Error('Enter a message first.');
  if (message.length > 20_000) throw new Error('Message exceeds the 20,000 character limit.');
  session.title = session.events.some((event) => event.kind === 'user') ? session.title : message.slice(0, 64);
  addEvent(session, 'user', message);
  session.status = 'running';
  session.updatedAt = Date.now();
  notify(session);

  const args = buildOpenCodeArgs(session, message);

  const child = spawn('opencode', args, {
    cwd: session.root,
    env: { ...process.env, NO_COLOR: '1', TERM: 'dumb' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    detached: process.platform !== 'win32',
  });
  children.set(sessionId, child);
  let stdoutBuffer = '';
  let stderrBuffer = '';
  const handleLine = (line: string) => {
    if (!line.trim()) return;
    const decoded = decodeOpenCodeLine(line);
    if (decoded.sessionId && !session.opencodeSessionId) {
      session.opencodeSessionId = decoded.sessionId;
      void persist();
    }
    for (const event of decoded.events) addEvent(session, event.kind, event.text);
  };
  child.stdout?.on('data', (chunk: Buffer) => {
    stdoutBuffer += chunk.toString();
    const lines = stdoutBuffer.split(/\r?\n/);
    stdoutBuffer = lines.pop() || '';
    for (const line of lines) handleLine(line);
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderrBuffer += chunk.toString();
    const lines = stderrBuffer.split(/\r?\n/);
    stderrBuffer = lines.pop() || '';
    for (const line of lines) if (line.trim()) addEvent(session, 'status', line.trim());
  });
  child.on('error', (error) => {
    addEvent(session, 'error', 'Could not start OpenCode: ' + error.message);
    session.status = 'failed';
    children.delete(sessionId);
    notify(session);
    void persist();
  });
  child.on('close', (code, signal) => {
    if (stdoutBuffer.trim()) handleLine(stdoutBuffer);
    if (stderrBuffer.trim()) addEvent(session, 'status', stderrBuffer.trim());
    session.lastExitCode = code;
    session.status = signal === 'SIGTERM' || signal === 'SIGKILL' ? 'cancelled' : code === 0 ? 'idle' : 'failed';
    if (code !== 0 && code !== null && !session.events.some((event) => event.kind === 'error')) {
      addEvent(session, 'error', 'OpenCode exited with code ' + code + '.');
    }
    children.delete(sessionId);
    session.updatedAt = Date.now();
    notify(session);
    void persist();
  });
  await persist();
  return session;
}
export async function cancelOpenCodeSession(sessionId: string): Promise<boolean> {
  const child = children.get(sessionId);
  const session = sessions.get(sessionId);
  if (!child || !session) return false;
  session.status = 'cancelled';
  if (child.pid && process.platform !== 'win32') {
    try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); }
  } else child.kill('SIGTERM');
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      if (child.pid && process.platform !== 'win32') {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      } else child.kill('SIGKILL');
    }
  }, 2500);
  timer.unref();
  notify(session);
  await persist();
  return true;
}
export async function setOpenCodeAutoApprove(sessionId: string, enabled: boolean): Promise<void> {
  await ensureLoaded();
  const session = sessions.get(sessionId);
  if (!session) throw new Error('OpenCode session not found.');
  if (session.status === 'running') throw new Error('Cannot change approval mode while a response is running.');
  session.autoApprove = enabled;
  session.updatedAt = Date.now();
  notify(session);
  await persist();
}
