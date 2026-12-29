import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { writeFileAtomic } from '../utils/atomic-write.js';

export type SerenaTimerAction = 'start' | 'heartbeat' | 'status' | 'stop';

interface SerenaTimerState {
  version: 1;
  timerId: string;
  status: 'active' | 'completed' | 'stopped';
  startedAt: number;
  durationMs: number;
  lastHeartbeatAt: number;
  heartbeatCount: number;
  task?: string;
  stoppedAt?: number;
}

const TIMER_FILE = path.join(os.homedir(), '.myriad-commander', 'serena-timer.json');
let queue: Promise<unknown> = Promise.resolve();

async function readState(): Promise<SerenaTimerState | undefined> {
  try {
    const parsed = JSON.parse(await fs.readFile(TIMER_FILE, 'utf8')) as Partial<SerenaTimerState>;
    if (parsed.version !== 1 || typeof parsed.timerId !== 'string' ||
        !['active', 'completed', 'stopped'].includes(String(parsed.status)) ||
        typeof parsed.startedAt !== 'number' || typeof parsed.durationMs !== 'number' ||
        typeof parsed.lastHeartbeatAt !== 'number' || typeof parsed.heartbeatCount !== 'number') {
      throw new Error('Serena timer state is invalid. Remove or repair ~/.myriad-commander/serena-timer.json.');
    }
    return parsed as SerenaTimerState;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function saveState(state: SerenaTimerState): Promise<void> {
  const directory = path.dirname(TIMER_FILE);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFileAtomic(TIMER_FILE, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    await fs.chmod(directory, 0o700);
    await fs.chmod(TIMER_FILE, 0o600);
  }
}

function snapshot(state: SerenaTimerState, now = Date.now()) {
  const elapsedMs = Math.max(0, now - state.startedAt);
  const remainingMs = Math.max(0, state.durationMs - elapsedMs);
  const expired = elapsedMs >= state.durationMs;
  if (expired && state.status === 'active') state.status = 'completed';
  return {
    timerId: state.timerId,
    status: state.status,
    task: state.task,
    startedAt: state.startedAt,
    lastHeartbeatAt: state.lastHeartbeatAt,
    heartbeatCount: state.heartbeatCount,
    durationMs: state.durationMs,
    elapsedMs,
    remainingMs,
    elapsedMinutes: Math.floor(elapsedMs / 60000),
    remainingMinutes: Math.ceil(remainingMs / 60000),
    shouldContinue: state.status === 'active' && !expired,
    expired,
  };
}

export async function serenaTimerHeartbeat(input: {
  action: SerenaTimerAction;
  durationMinutes?: number;
  timerId?: string;
  task?: string;
}) {
  const run = queue.catch(() => undefined).then(async () => {
    const now = Date.now();
    let state = await readState();

    if (input.action === 'start') {
      if (state?.status === 'active' && now - state.startedAt < state.durationMs) {
        return { ...snapshot(state, now), started: false, message: 'A Serena work timer is already active. Continue using its timerId, or stop it before starting another.' };
      }
      const durationMinutes = input.durationMinutes ?? 60;
      state = {
        version: 1,
        timerId: randomUUID(),
        status: 'active',
        startedAt: now,
        durationMs: durationMinutes * 60_000,
        lastHeartbeatAt: now,
        heartbeatCount: 0,
        task: input.task?.trim() || undefined,
      };
      await saveState(state);
      return { ...snapshot(state, now), started: true, message: 'Serena work timer started. Call this tool with action=heartbeat after each bounded work task; stop when shouldContinue is false.' };
    }

    if (!state) {
      return { active: false, shouldContinue: false, message: 'No Serena work timer exists. Start one with action=start.' };
    }
    if (input.timerId && input.timerId !== state.timerId) {
      throw new Error('The supplied timerId does not match the active or most recent Serena timer.');
    }

    if (input.action === 'heartbeat') {
      if (state.status === 'active') {
        state.lastHeartbeatAt = now;
        state.heartbeatCount++;
        if (input.task?.trim()) state.task = input.task.trim().slice(0, 500);
      }
      const result = snapshot(state, now);
      await saveState(state);
      return { ...result, active: state.status === 'active', message: result.shouldContinue ? 'Timer active. Complete the next bounded task, then heartbeat again.' : 'Timer finished. Do not start another work task.' };
    }

    if (input.action === 'stop') {
      if (state.status === 'active') {
        state.status = 'stopped';
        state.stoppedAt = now;
        await saveState(state);
      }
      return { ...snapshot(state, now), active: false, message: 'Serena work timer stopped.' };
    }

    const result = snapshot(state, now);
    if (state.status !== 'active') await saveState(state);
    return { ...result, active: state.status === 'active', message: state.status === 'active' ? 'Timer is active.' : 'No active Serena work timer.' };
  });
  queue = run;
  return run;
}
