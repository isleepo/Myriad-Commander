import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { writeFileAtomic } from '../utils/atomic-write.js';

export type NexusSessionState = 'available' | 'working' | 'waiting' | 'paused' | 'interrupted' | 'completed';
export type NexusMessageKind = 'direct' | 'broadcast' | 'handoff' | 'system';

export interface NexusMessage {
  id: string;
  from: string;
  to: string;
  kind: NexusMessageKind;
  text: string;
  createdAt: number;
  deliveredAt?: number;
  readAt?: number;
  acknowledgedAt?: number;
}

export interface NexusSession {
  id: string;
  displayName: string;
  role?: string;
  project?: string;
  state: NexusSessionState;
  activity: string;
  task?: string;
  createdAt: number;
  updatedAt: number;
  lastSeenAt: number;
  lastInboxCheckAt?: number;
  unreadCount: number;
  stopRequest?: { mode: 'graceful' | 'now'; requestedAt: number; requestedBy: string };
  pauseRequest?: { requestedAt: number; requestedBy: string };
  resumeRequest?: { requestedAt: number; requestedBy: string };
  checkpoint?: { summary: string; remaining?: string; updatedAt: number };
}

interface NexusState {
  version: 1;
  sessions: NexusSession[];
  messages: NexusMessage[];
}

const STATE_FILE = path.join(os.homedir(), '.myriad-commander', 'nexus-state.json');
const LOCK_DIR = STATE_FILE + '.lock';
const RECOVERY_DIR = LOCK_DIR + '.recovery';
const MAX_SESSIONS = 100;
const MAX_MESSAGES = 2000;
const MAX_MESSAGE_LENGTH = 10000;
const NAME_ADJECTIVES = ['Amber', 'Ashen', 'Bright', 'Cedar', 'Cinder', 'Copper', 'Distant', 'Ember', 'Frost', 'Golden', 'Hidden', 'Indigo', 'Ivory', 'Juniper', 'Moss', 'Quiet', 'Silver', 'Solar', 'Velvet', 'Winter'];
const NAME_NOUNS = ['Badger', 'Comet', 'Crane', 'Fox', 'Harbor', 'Heron', 'Kestrel', 'Lantern', 'Maple', 'Marten', 'Moth', 'Otter', 'Pine', 'Raven', 'River', 'Sparrow', 'Thistle', 'Voyager', 'Willow', 'Wren'];

let state: NexusState | undefined;
let queue: Promise<unknown> = Promise.resolve();

function emptyState(): NexusState {
  return { version: 1, sessions: [], messages: [] };
}

async function load(): Promise<NexusState> {
  // Reload on every read: the MCP server and terminal UI are separate processes.
  try {
    const parsed = JSON.parse(await fs.readFile(STATE_FILE, 'utf8')) as Partial<NexusState>;
    if (parsed.version !== 1 || !Array.isArray(parsed.sessions) || !Array.isArray(parsed.messages)) {
      throw new Error('Unsupported Nexus state format.');
    }
    state = { version: 1, sessions: parsed.sessions, messages: parsed.messages };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') state = emptyState();
    else throw error;
  }
  return state;
}

async function persist(data: NexusState): Promise<void> {
  const directory = path.dirname(STATE_FILE);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFileAtomic(STATE_FILE, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    await fs.chmod(directory, 0o700);
    await fs.chmod(STATE_FILE, 0o600);
  }
}

async function recoverStaleLock(): Promise<boolean> {
  try {
    await fs.mkdir(RECOVERY_DIR, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
  try {
    try {
      const lock = await fs.stat(LOCK_DIR);
      if (Date.now() - lock.mtimeMs <= 30000) return false;
      await fs.rm(LOCK_DIR, { recursive: true, force: true });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
      throw error;
    }
  } finally {
    await fs.rm(RECOVERY_DIR, { recursive: true, force: true });
  }
}

async function withFileLock<T>(operation: () => Promise<T>): Promise<T> {
  await fs.mkdir(path.dirname(STATE_FILE), { recursive: true, mode: 0o700 });
  const startedAt = Date.now();
  let retryDelay = 20;
  while (true) {
    try {
      await fs.mkdir(LOCK_DIR, { mode: 0o700 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      try {
        const lock = await fs.stat(LOCK_DIR);
        if (Date.now() - lock.mtimeMs > 30000 && await recoverStaleLock()) continue;
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw statError;
      }
      if (Date.now() - startedAt > 15000) throw new Error('Timed out waiting for the Nexus state lock.');
      await new Promise((resolve) => setTimeout(resolve, retryDelay));
      retryDelay = Math.min(retryDelay * 2, 250);
    }
  }
  try {
    return await operation();
  } finally {
    await fs.rm(LOCK_DIR, { recursive: true, force: true });
  }
}

function pruneMessages(data: NexusState): void {
  if (data.messages.length <= MAX_MESSAGES) return;
  data.messages = data.messages.slice(-MAX_MESSAGES);
  const unread = new Map<string, number>();
  for (const message of data.messages) {
    if (!message.readAt) unread.set(message.to, (unread.get(message.to) ?? 0) + 1);
  }
  for (const session of data.sessions) session.unreadCount = unread.get(session.id) ?? 0;
}

async function mutate<T>(operation: (data: NexusState) => T | Promise<T>): Promise<T> {
  const run = queue.catch(() => undefined).then(() => withFileLock(async () => {
    const data = await load();
    const result = await operation(data);
    pruneMessages(data);
    await persist(data);
    return result;
  }));
  queue = run;
  return run as Promise<T>;
}

function cleanText(value: string, limit = MAX_MESSAGE_LENGTH): string {
  const text = value.trim();
  if (!text) throw new Error('Message cannot be empty.');
  if (text.length > limit) throw new Error(`Text exceeds the ${limit.toLocaleString()} character limit.`);
  return text;
}

function makeName(existing: Set<string>): string {
  for (let attempt = 0; attempt < 200; attempt++) {
    const adjective = NAME_ADJECTIVES[Math.floor(Math.random() * NAME_ADJECTIVES.length)];
    const noun = NAME_NOUNS[Math.floor(Math.random() * NAME_NOUNS.length)];
    const name = adjective + ' ' + noun;
    if (!existing.has(name.toLowerCase())) return name;
  }
  return 'Chat ' + randomUUID().slice(0, 8);
}

function nextMessageTime(data: NexusState): number {
  return Math.max(Date.now(), (data.messages[data.messages.length - 1]?.createdAt ?? 0) + 1);
}

function sessionById(data: NexusState, id: string): NexusSession {
  const session = data.sessions.find((item) => item.id === id);
  if (!session) throw new Error('Nexus session not found.');
  return session;
}

export async function registerNexusSession(input: { displayName?: string; role?: string; project?: string }): Promise<NexusSession> {
  return mutate((data) => {
    const now = Date.now();
    if (data.sessions.length >= MAX_SESSIONS) {
      const removable = [...data.sessions]
        .filter((item) => item.state !== 'working' && item.state !== 'waiting')
        .sort((left, right) => left.updatedAt - right.updatedAt)[0];
      if (!removable) throw new Error('Nexus session limit reached; all registered sessions are actively working or waiting.');
      data.sessions = data.sessions.filter((item) => item.id !== removable.id);
      data.messages = data.messages.filter((message) => message.from !== removable.id && message.to !== removable.id);
    }
    const names = new Set(data.sessions.map((session) => session.displayName.toLowerCase()));
    const requestedName = input.displayName?.trim();
    if (requestedName && names.has(requestedName.toLowerCase())) throw new Error('That display name is already in use.');
    const displayName = requestedName ? cleanText(requestedName, 64) : makeName(names);
    const session: NexusSession = {
      id: randomUUID(),
      displayName,
      role: input.role?.trim() || undefined,
      project: input.project?.trim() || undefined,
      state: 'available',
      activity: 'Connected',
      createdAt: now,
      updatedAt: now,
      lastSeenAt: now,
      unreadCount: 0,
    };
    data.sessions.push(session);
    return session;
  });
}

export async function listNexusSessions(): Promise<NexusSession[]> {
  const data = await load();
  return [...data.sessions].sort((a, b) => b.updatedAt - a.updatedAt).map((item) => ({ ...item }));
}

export async function getNexusSession(id: string): Promise<NexusSession> {
  const data = await load();
  return { ...sessionById(data, id) };
}

export async function updateNexusSession(input: {
  sessionId: string;
  state?: NexusSessionState;
  activity?: string;
  task?: string | null;
}): Promise<NexusSession> {
  return mutate((data) => {
    const session = sessionById(data, input.sessionId);
    if (input.state) {
      session.state = input.state;
      if (input.state === 'available' || input.state === 'completed' || input.state === 'interrupted') session.stopRequest = undefined;
      if (input.state === 'paused') session.pauseRequest = undefined;
      if (input.state === 'working' || input.state === 'available') session.resumeRequest = undefined;
    }
    if (input.activity !== undefined) session.activity = cleanText(input.activity, 500);
    if (input.task !== undefined) session.task = input.task === null ? undefined : cleanText(input.task, 500);
    session.updatedAt = Date.now();
    session.lastSeenAt = session.updatedAt;
    return { ...session };
  });
}

export async function sendNexusMessage(input: { from: string; to: string; text: string }): Promise<NexusMessage> {
  return mutate((data) => {
    const sender = sessionById(data, input.from);
    const recipient = sessionById(data, input.to);
    if (sender.id === recipient.id) throw new Error('A direct message must target a different session.');
    const message: NexusMessage = {
      id: randomUUID(), from: sender.id, to: recipient.id, kind: 'direct',
      text: cleanText(input.text), createdAt: nextMessageTime(data),
    };
    data.messages.push(message);
    recipient.unreadCount++;
    recipient.updatedAt = message.createdAt;
    return message;
  });
}

function isStopWorkCommand(message: NexusMessage): boolean {
  return message.from === 'user' && message.text.trim().toLowerCase() === 'mcmd stop work';
}

function latchGracefulStop(session: NexusSession, message: NexusMessage): void {
  if (session.stopRequest?.mode !== 'now') {
    session.stopRequest = {
      mode: 'graceful',
      requestedAt: message.createdAt,
      requestedBy: 'user',
    };
  }
  session.pauseRequest = undefined;
  session.resumeRequest = undefined;
}

export async function checkNexusInbox(input: { sessionId: string; after?: number; markRead?: boolean }): Promise<{ messages: NexusMessage[]; cursor: number; state: NexusSessionState; stopRequest?: NexusSession['stopRequest']; pauseRequest?: NexusSession['pauseRequest']; resumeRequest?: NexusSession['resumeRequest'] }> {
  return mutate((data) => {
    const session = sessionById(data, input.sessionId);
    const messages = data.messages.filter((message) =>
      message.to === session.id && (!input.after || message.createdAt > input.after),
    ).slice(0, 100);
    const now = Date.now();
    const stopCommand = messages.find(isStopWorkCommand);
    if (stopCommand) latchGracefulStop(session, stopCommand);
    if (input.markRead !== false) {
      for (const message of messages) {
        message.deliveredAt ??= now;
        message.readAt ??= now;
      }
      session.unreadCount = data.messages.filter((message) => message.to === session.id && !message.readAt).length;
      session.lastInboxCheckAt = now;
      session.lastSeenAt = now;
      session.updatedAt = now;
    }
    return {
      messages: messages.map((message) => ({ ...message })),
      cursor: messages.reduce((max, message) => Math.max(max, message.createdAt), input.after ?? 0),
      state: session.state,
      stopRequest: session.stopRequest ? { ...session.stopRequest } : undefined,
      pauseRequest: session.pauseRequest ? { ...session.pauseRequest } : undefined,
      resumeRequest: session.resumeRequest ? { ...session.resumeRequest } : undefined,
    };
  });
}

/**
 * One iteration of the Nexus agent work loop.
 * The GPT agent calls this at startup and after each bounded task; MC does not re-invoke a dormant GPT session.
 */
export async function nexusHeartbeat(input: { sessionId: string; after?: number }): Promise<{
  heartbeatAt: number;
  cursor: number;
  messages: NexusMessage[];
  shouldContinue: boolean;
  stopWork: boolean;
  stopRequest?: NexusSession['stopRequest'];
  pauseRequested: boolean;
  resumeRequested: boolean;
  nextAction: 'continue' | 'pause' | 'stop';
}> {
  const inbox = await checkNexusInbox({ ...input, markRead: true });
  const stopWork = Boolean(inbox.stopRequest);
  // A session that has acknowledged a pause by entering the paused state must
  // remain paused even though updateNexusSession clears the original request.
  const pauseRequested = Boolean(inbox.pauseRequest) || (inbox.state === 'paused' && !inbox.resumeRequest);
  const nextAction = stopWork ? 'stop' : pauseRequested ? 'pause' : 'continue';
  return {
    heartbeatAt: Date.now(),
    cursor: inbox.cursor,
    messages: inbox.messages,
    shouldContinue: nextAction === 'continue',
    stopWork,
    stopRequest: inbox.stopRequest,
    pauseRequested,
    resumeRequested: Boolean(inbox.resumeRequest),
    nextAction,
  };
}

export async function acknowledgeNexusMessage(input: { sessionId: string; messageId: string }): Promise<boolean> {
  return mutate((data) => {
    const message = data.messages.find((item) => item.id === input.messageId && item.to === input.sessionId);
    if (!message) return false;
    const now = Date.now();
    message.deliveredAt ??= now;
    message.readAt ??= now;
    message.acknowledgedAt ??= now;
    const session = sessionById(data, input.sessionId);
    session.unreadCount = data.messages.filter((item) => item.to === session.id && !item.readAt).length;
    session.updatedAt = now;
    session.lastSeenAt = now;
    return true;
  });
}

export async function renameNexusSession(input: { sessionId: string; displayName: string }): Promise<NexusSession> {
  return mutate((data) => {
    const session = sessionById(data, input.sessionId);
    const name = cleanText(input.displayName, 64);
    if (data.sessions.some((item) => item.id !== session.id && item.displayName.toLowerCase() === name.toLowerCase())) {
      throw new Error('That display name is already in use.');
    }
    session.displayName = name;
    session.updatedAt = Date.now();
    return { ...session };
  });
}

export async function sendNexusOperatorMessage(input: { to: string; text: string }): Promise<NexusMessage> {
  return mutate((data) => {
    const recipient = sessionById(data, input.to);
    const message: NexusMessage = {
      id: randomUUID(), from: 'user', to: recipient.id, kind: 'direct',
      text: cleanText(input.text), createdAt: nextMessageTime(data),
    };
    data.messages.push(message);
    recipient.unreadCount++;
    recipient.updatedAt = message.createdAt;
    if (isStopWorkCommand(message)) latchGracefulStop(recipient, message);
    return message;
  });
}

export async function sendNexusReply(input: { sessionId: string; text: string }): Promise<NexusMessage> {
  return mutate((data) => {
    const sender = sessionById(data, input.sessionId);
    const message: NexusMessage = {
      id: randomUUID(), from: sender.id, to: 'user', kind: 'direct',
      text: cleanText(input.text), createdAt: nextMessageTime(data),
    };
    data.messages.push(message);
    sender.updatedAt = message.createdAt;
    sender.lastSeenAt = message.createdAt;
    return message;
  });
}

export async function getNexusConversation(sessionId: string, limit = 100): Promise<NexusMessage[]> {
  const data = await load();
  sessionById(data, sessionId);
  return data.messages
    .filter((message) => message.to === sessionId || message.from === sessionId)
    .slice(-Math.max(1, Math.min(500, limit)))
    .map((message) => ({ ...message }));
}

export async function saveNexusCheckpoint(input: { sessionId: string; summary: string; remaining?: string }): Promise<NexusSession> {
  return mutate((data) => {
    const session = sessionById(data, input.sessionId);
    const now = Date.now();
    session.checkpoint = {
      summary: cleanText(input.summary, 4000),
      remaining: input.remaining?.trim() ? cleanText(input.remaining, 2000) : undefined,
      updatedAt: now,
    };
    session.updatedAt = now;
    session.lastSeenAt = now;
    return { ...session };
  });
}

export async function requestNexusStop(input: { sessionId: string; mode: 'graceful' | 'now' }): Promise<NexusSession> {
  return mutate((data) => {
    const session = sessionById(data, input.sessionId);
    session.stopRequest = { mode: input.mode, requestedAt: Date.now(), requestedBy: 'user' };
    session.pauseRequest = undefined;
    session.resumeRequest = undefined;
    session.updatedAt = Date.now();
    return { ...session };
  });
}

export async function requestNexusPause(sessionId: string): Promise<NexusSession> {
  return mutate((data) => {
    const session = sessionById(data, sessionId);
    session.pauseRequest = { requestedAt: Date.now(), requestedBy: 'user' };
    session.resumeRequest = undefined;
    session.updatedAt = Date.now();
    return { ...session };
  });
}

export async function requestNexusResume(sessionId: string): Promise<NexusSession> {
  return mutate((data) => {
    const session = sessionById(data, sessionId);
    session.resumeRequest = { requestedAt: Date.now(), requestedBy: 'user' };
    session.pauseRequest = undefined;
    session.updatedAt = Date.now();
    return { ...session };
  });
}
