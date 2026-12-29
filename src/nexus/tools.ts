import {
  acknowledgeNexusMessage,
  checkNexusInbox,
  nexusHeartbeat,
  listNexusSessions,
  registerNexusSession,
  renameNexusSession,
  saveNexusCheckpoint,
  sendNexusMessage,
  sendNexusReply,
  updateNexusSession,
} from './store.js';
import type { ServerResult } from '../types.js';


function result(value: unknown): ServerResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

export const nexusRegisterSessionTool = async (args: { displayName?: string; role?: string; project?: string }): Promise<ServerResult> =>
  result(await registerNexusSession(args));

export const nexusListSessionsTool = async (): Promise<ServerResult> =>
  result({ sessions: await listNexusSessions() });

export const nexusUpdateSessionTool = async (args: { sessionId: string; state?: 'available' | 'working' | 'waiting' | 'paused' | 'interrupted' | 'completed'; activity?: string; task?: string | null }): Promise<ServerResult> =>
  result(await updateNexusSession(args));

export const nexusSendMessageTool = async (args: { from: string; to: string; text: string }): Promise<ServerResult> =>
  result(await sendNexusMessage(args));

export const nexusSendReplyTool = async (args: { sessionId: string; text: string }): Promise<ServerResult> =>
  result(await sendNexusReply(args));

export const nexusHeartbeatTool = async (args: { sessionId: string; after?: number }): Promise<ServerResult> =>
  result(await nexusHeartbeat(args));

export const nexusCheckInboxTool = async (args: { sessionId: string; after?: number; markRead?: boolean }): Promise<ServerResult> =>
  result(await checkNexusInbox(args));

export const nexusAcknowledgeMessageTool = async (args: { sessionId: string; messageId: string }): Promise<ServerResult> =>
  result({ acknowledged: await acknowledgeNexusMessage(args) });

export const nexusSaveCheckpointTool = async (args: { sessionId: string; summary: string; remaining?: string }): Promise<ServerResult> =>
  result(await saveNexusCheckpoint(args));

export const nexusRenameSessionTool = async (args: { sessionId: string; displayName: string }): Promise<ServerResult> =>
  result(await renameNexusSession(args));
