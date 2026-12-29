import { serenaTimerHeartbeat } from './serena-timer.js';
import type { ServerResult } from '../types.js';

export const serenaTimerHeartbeatTool = async (args: {
  action: 'start' | 'heartbeat' | 'status' | 'stop';
  durationMinutes?: number;
  timerId?: string;
  task?: string;
}): Promise<ServerResult> => ({
  content: [{ type: 'text', text: JSON.stringify(await serenaTimerHeartbeat(args), null, 2) }],
});
