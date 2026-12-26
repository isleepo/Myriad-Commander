import { DurableObject } from "cloudflare:workers";

const MAX_BODY_BYTES = 25 * 1024 * 1024;
const START_TIMEOUT_MS = 120_000;
const OPEN = 1;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function encodeFrame(message, body) {
  const metadata = new TextEncoder().encode(JSON.stringify({ v: 1, ...message }));
  if (metadata.byteLength > 65536) throw new Error("Relay metadata exceeds 64 KiB.");
  const payload = body ? new Uint8Array(body) : new Uint8Array(0);
  const frame = new Uint8Array(4 + metadata.byteLength + payload.byteLength);
  new DataView(frame.buffer).setUint32(0, metadata.byteLength, false);
  frame.set(metadata, 4);
  frame.set(payload, 4 + metadata.byteLength);
  return frame;
}

function decodeFrame(raw) {
  const data = raw instanceof ArrayBuffer
    ? new Uint8Array(raw)
    : ArrayBuffer.isView(raw)
      ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
      : null;
  if (!data || data.byteLength < 4) throw new Error("Relay frame is truncated.");
  const metadataLength = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(0, false);
  if (metadataLength < 2 || metadataLength > 65536 || 4 + metadataLength > data.byteLength) {
    throw new Error("Relay frame metadata length is invalid.");
  }
  const envelope = JSON.parse(new TextDecoder().decode(data.subarray(4, 4 + metadataLength)));
  if (envelope.v !== 1 || typeof envelope.id !== "string" ||
      !["request", "response-start", "response-chunk", "response-end", "cancel", "error"].includes(envelope.type)) {
    throw new Error("Relay frame metadata is invalid.");
  }
  const { v: _version, ...message } = envelope;
  return { message, body: data.subarray(4 + metadataLength) };
}

const BLOCKED_HEADERS = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade", "host",
  "content-length", "content-encoding",
]);

function cleanHeaders(headers) {
  const result = {};
  for (const [key, value] of headers) {
    if (!BLOCKED_HEADERS.has(key.toLowerCase())) result[key] = value;
  }
  return result;
}

export class MyriadGateway extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // Restore the accepted socket after Durable Object hibernation/reconstruction.
    this.agent = ctx.getWebSockets("agent")[0] || null;
    this.pending = new Map();
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === "/agent") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("WebSocket upgrade required.", { status: 426 });
      }
      const auth = request.headers.get("Authorization") || "";
      if (!constantTimeEqual(auth, `Bearer ${this.env.AGENT_SECRET || ""}`)) {
        return new Response("Unauthorized.", { status: 401 });
      }
      if (this.agent?.readyState === OPEN) {
        try { this.agent.close(4001, "Replaced by a newer authenticated MC connection."); } catch {}
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      server.binaryType = "arraybuffer";
      // Use the Durable Object WebSocket Hibernation API. Plain accept() does
      // not reliably retain this in-memory socket across DO lifecycle changes.
      this.ctx.acceptWebSocket(server, ["agent"]);
      this.agent = server;
      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname === "/health") {
      return json({ status: "ok", agentConnected: this.agent?.readyState === OPEN });
    }

    return this.forward(request, url);
  }

  async forward(request, url) {
    const socket = this.agent;
    if (!socket || socket.readyState !== OPEN) {
      return json({ error: "Myriad Commander device is offline. Start mcmd." }, 503);
    }

    let body = new Uint8Array(0);
    if (!["GET", "HEAD"].includes(request.method)) {
      const buffer = await request.arrayBuffer();
      if (buffer.byteLength > MAX_BODY_BYTES) return json({ error: "Request body exceeds the 25 MiB relay limit." }, 413);
      body = new Uint8Array(buffer);
    }

    const id = crypto.randomUUID();
    const headers = cleanHeaders(request.headers);
    const clientIp = request.headers.get("CF-Connecting-IP");
    if (clientIp) headers["x-forwarded-for"] = clientIp;
    const message = {
      type: "request",
      id,
      method: request.method,
      path: url.pathname + url.search,
      headers,
    };

    let resolveStart;
    let rejectStart;
    const started = new Promise((resolve, reject) => {
      resolveStart = resolve;
      rejectStart = reject;
    });
    const stream = new TransformStream();
    const writer = stream.writable.getWriter();
    const entry = {
      writer,
      resolveStart,
      rejectStart,
      started: false,
      startTimer: null,
      idleTimer: null,
      idleTimeoutMs: request.method === "GET" ? 24 * 60 * 60 * 1000 : 300_000,
      abortHandler: null,
      cleanup: null,
    };

    const clearEntry = () => {
      clearTimeout(entry.startTimer);
      clearTimeout(entry.idleTimer);
      this.pending.delete(id);
      if (entry.abortHandler) request.signal.removeEventListener("abort", entry.abortHandler);
    };

    entry.startTimer = setTimeout(() => {
      if (!entry.started) {
        clearEntry();
        rejectStart(new Error("MC did not respond within 120 seconds."));
        void writer.abort().catch(() => {});
        try { if (socket.readyState === OPEN) socket.send(encodeFrame({ type: "cancel", id })); } catch {}
      }
    }, START_TIMEOUT_MS);

    const resetIdleTimer = () => {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = setTimeout(() => {
        clearEntry();
        void writer.abort(new Error("MC response stream was idle for too long.")).catch(() => {});
        try { if (socket.readyState === OPEN) socket.send(encodeFrame({ type: "cancel", id })); } catch {}
      }, entry.idleTimeoutMs);
    };

    entry.resetIdleTimer = resetIdleTimer;
    entry.cleanup = clearEntry;
    this.pending.set(id, entry);

    entry.abortHandler = () => {
      clearEntry();
      try { if (socket.readyState === OPEN) socket.send(encodeFrame({ type: "cancel", id })); } catch {}
      if (!entry.started) rejectStart(new Error("Client disconnected."));
      void writer.abort().catch(() => {});
    };
    if (request.signal.aborted) entry.abortHandler();
    else request.signal.addEventListener("abort", entry.abortHandler, { once: true });

    try {
      socket.send(encodeFrame(message, body));
    } catch {
      clearEntry();
      rejectStart(new Error("MC relay connection is unavailable."));
    }

    try {
      const result = await started;
      const status = result.status;
      const responseHeaders = new Headers(result.headers);
      responseHeaders.set("cache-control", "no-store");
      if ([204, 205, 304].includes(status)) {
        clearEntry();
        void writer.close().catch(() => {});
        return new Response(null, { status, headers: responseHeaders });
      }
      return new Response(stream.readable, { status, headers: responseHeaders });
    } catch (error) {
      clearEntry();
      return json({ error: error instanceof Error ? error.message : "MC relay failed." }, 502);
    }
  }

  async webSocketMessage(socket, message) {
    if (socket !== this.agent) return;
    await this.onAgentMessage(socket, message);
  }

  webSocketClose(socket) {
    this.onAgentClose(socket);
  }

  webSocketError(socket) {
    this.onAgentClose(socket);
  }

  async onAgentMessage(socket, raw) {
    if (socket !== this.agent) return;
    let decoded;
    try { decoded = decodeFrame(raw); } catch (error) { console.error("MC relay frame decode failed", String(error), Object.prototype.toString.call(raw)); return; }
    const { message, body } = decoded;
    const entry = this.pending.get(message.id);
    if (!entry) return;

    if (message.type === "response-start") {
      if (entry.started) return;
      entry.started = true;
      clearTimeout(entry.startTimer);
      entry.resetIdleTimer();
      entry.resolveStart({
        status: Number.isInteger(message.status) && message.status >= 200 && message.status <= 599 ? message.status : 502,
        headers: message.headers && typeof message.headers === "object" ? message.headers : {},
      });
      return;
    }

    if (message.type === "response-chunk") {
      if (!entry.started || body.byteLength === 0) return;
      entry.resetIdleTimer();
      try { await entry.writer.write(body); } catch { entry.cleanup(); }
      return;
    }

    if (message.type === "response-end") {
      entry.cleanup();
      try { await entry.writer.close(); } catch {}
      return;
    }

    if (message.type === "error") {
      entry.cleanup();
      const error = new Error(typeof message.message === "string" ? message.message : "MC relay error.");
      if (!entry.started) entry.rejectStart(error);
      else try { await entry.writer.abort(error); } catch {}
    }
  }

  onAgentClose(socket) {
    if (this.agent === socket) this.agent = null;
    for (const [id, entry] of this.pending) {
      entry.cleanup();
      const error = new Error("MC device disconnected.");
      if (!entry.started) entry.rejectStart(error);
      else void entry.writer.abort(error).catch(() => {});
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/icon.svg" && env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    const id = env.MC_GATEWAY.idFromName("myriad-personal");
    return env.MC_GATEWAY.get(id).fetch(request);
  },
};
