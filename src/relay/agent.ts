import WebSocket from 'ws';
import { logger } from '../utils/logger.js';
import { decodeRelayFrame, encodeRelayFrame, MAX_RELAY_BODY_BYTES, RELAY_HEARTBEAT_MS, type RelayMessage, type RelayRequest, safeHeaders } from './protocol.js';

export interface RelayAgentOptions {
  relayUrl: string;
  secret: string;
  localOrigin?: string;
  localAuthorization?: string;
  reconnectMinMs?: number;
  reconnectMaxMs?: number;
  heartbeatTimeoutMs?: number;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function sendFrame(socket: WebSocket, message: RelayMessage, body?: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    if (socket.readyState !== WebSocket.OPEN) {
      reject(new Error('Relay socket is not open.'));
      return;
    }
    socket.send(encodeRelayFrame(message, body), { binary: true }, error => error ? reject(error) : resolve());
  });
}

export async function runRelayAgent(options: RelayAgentOptions): Promise<never> {
  const localOrigin = options.localOrigin || 'http://127.0.0.1:8765';
  const min = options.reconnectMinMs ?? 500;
  const max = options.reconnectMaxMs ?? 15000;
  const heartbeatTimeout = options.heartbeatTimeoutMs ?? 65000;
  let delay = min;

  for (;;) {
    try {
      await new Promise<void>(resolve => {
        const socket = new WebSocket(options.relayUrl, {
          headers: { authorization: `Bearer ${options.secret}` },
          perMessageDeflate: false,
          handshakeTimeout: 15000,
          maxPayload: MAX_RELAY_BODY_BYTES + 65536,
        });
        let heartbeat: ReturnType<typeof setInterval> | undefined;
        let closed = false;
        let lastPong = Date.now();
        const active = new Map<string, AbortController>();

        const finish = () => {
          if (closed) return;
          closed = true;
          if (heartbeat) clearInterval(heartbeat);
          for (const controller of active.values()) controller.abort();
          active.clear();
          resolve();
        };

        socket.once('open', () => {
          delay = min;
          lastPong = Date.now();
          logger.info('MC private relay connected.');
          heartbeat = setInterval(() => {
            if (socket.readyState !== WebSocket.OPEN) return;
            if (Date.now() - lastPong > heartbeatTimeout) {
              logger.warning('MC relay heartbeat timed out; reconnecting.');
              socket.terminate();
              return;
            }
            socket.ping((error?: Error) => {
              if (error) logger.warning(`MC relay heartbeat send failed: ${error.message}`);
            });
          }, RELAY_HEARTBEAT_MS);
        });

        socket.on('pong', () => {
          lastPong = Date.now();
        });

        socket.on('message', raw => {
          let decoded: { message: RelayMessage; body: Buffer };
          try {
            decoded = decodeRelayFrame(raw as Buffer);
          } catch {
            logger.warning('Ignored malformed relay frame.');
            return;
          }
          const message = decoded.message;
          if (message.type === 'cancel') {
            active.get(message.id)?.abort();
            return;
          }
          if (message.type !== 'request') return;
          const controller = new AbortController();
          active.set(message.id, controller);
          void handleRequest(message, decoded.body, localOrigin, options.localAuthorization, socket, controller.signal)
            .catch(async error => {
              if (socket.readyState === WebSocket.OPEN) {
                try {
                  await sendFrame(socket, {
                    type: 'error',
                    id: message.id,
                    message: error instanceof Error ? error.message : String(error),
                  });
                } catch {}
              }
            })
            .finally(() => active.delete(message.id));
        });

        socket.on('error', error => logger.warning(`MC relay connection error: ${error.message}`));
        socket.once('close', (code, reason) => {
          logger.warning(`MC private relay disconnected (code ${code}${reason.length ? `, reason ${reason.toString()}` : ''}).`);
          finish();
        });
        socket.once('unexpected-response', (_request, response) => {
          logger.error(`MC relay rejected connection: HTTP ${response.statusCode}`);
          finish();
        });
      });
    } catch (error) {
      logger.warning(`MC relay failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    await sleep(delay + Math.floor(Math.random() * Math.min(delay / 4, 1000)));
    delay = Math.min(max, delay * 2);
  }
}

async function handleRequest(
  message: RelayRequest,
  body: Buffer,
  localOrigin: string,
  localAuthorization: string | undefined,
  socket: WebSocket,
  signal: AbortSignal,
) {
  const origin = new URL(localOrigin);
  const url = new URL(message.path, origin);
  if (url.origin !== origin.origin) throw new Error('Relay request attempted to leave the local MCP origin.');
  if (body.length > MAX_RELAY_BODY_BYTES) throw new Error('Relay request body exceeds configured limit.');
  // Buffer is already a Uint8Array; create a view instead of copying the full request body.
  const requestBody = body.length
    ? new Uint8Array(body.buffer as ArrayBuffer, body.byteOffset, body.byteLength)
    : undefined;
  const timeout = message.method === 'GET' ? 24 * 60 * 60 * 1000 : 300000;
  const headers = { ...message.headers };
  if (localAuthorization) headers.authorization = `Bearer ${localAuthorization}`;
  const response = await fetch(url, {
    method: message.method,
    headers,
    body: requestBody && !['GET', 'HEAD'].includes(message.method) ? requestBody : undefined,
    redirect: 'manual',
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
  });
  await sendFrame(socket, {
    type: 'response-start',
    id: message.id,
    status: response.status,
    headers: safeHeaders(Object.fromEntries(response.headers.entries())),
  });
  if (!response.body) {
    await sendFrame(socket, { type: 'response-end', id: message.id });
    return;
  }
  const reader = response.body.getReader();
  const isEventStream = (response.headers.get('content-type') || '').toLowerCase().includes('text/event-stream');
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.length) continue;
      total += value.length;
      if (!isEventStream && total > MAX_RELAY_BODY_BYTES) {
        throw new Error('Relay response body exceeds configured limit.');
      }
      for (let offset = 0; offset < value.length; offset += 64 * 1024) {
        const chunkLength = Math.min(64 * 1024, value.length - offset);
        // Share the fetch chunk's backing buffer; encodeRelayFrame performs the one
        // necessary copy when assembling the WebSocket frame.
        const chunk = Buffer.from(value.buffer as ArrayBuffer, value.byteOffset + offset, chunkLength);
        await sendFrame(socket, { type: 'response-chunk', id: message.id }, chunk);
      }
    }
  } finally {
    reader.releaseLock();
  }
  await sendFrame(socket, { type: 'response-end', id: message.id });
}
