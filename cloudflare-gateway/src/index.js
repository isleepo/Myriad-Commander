import { DurableObject } from "cloudflare:workers";

const MAX_BODY_BYTES = 25 * 1024 * 1024;
const START_TIMEOUT_MS = 120_000;
const OPEN = 1;
const DEVICES = new Set(["phone", "chromebook"]);

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  }});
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
  frame.set(metadata, 4); frame.set(payload, 4 + metadata.byteLength);
  return frame;
}
function decodeFrame(raw) {
  const data = raw instanceof ArrayBuffer ? new Uint8Array(raw) : ArrayBuffer.isView(raw)
    ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength) : null;
  if (!data || data.byteLength < 4) throw new Error("Relay frame is truncated.");
  const metadataLength = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(0, false);
  if (metadataLength < 2 || metadataLength > 65536 || 4 + metadataLength > data.byteLength) throw new Error("Relay frame metadata length is invalid.");
  const envelope = JSON.parse(new TextDecoder().decode(data.subarray(4, 4 + metadataLength)));
  if (envelope.v !== 1 || typeof envelope.id !== "string" ||
      !["request", "response-start", "response-chunk", "response-end", "cancel", "error"].includes(envelope.type)) throw new Error("Relay frame metadata is invalid.");
  const { v: _version, ...message } = envelope;
  return { message, body: data.subarray(4 + metadataLength) };
}
const BLOCKED_HEADERS = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "host", "content-length", "content-encoding"]);
function cleanHeaders(headers) {
  const result = {};
  for (const [key, value] of headers) if (!BLOCKED_HEADERS.has(key.toLowerCase())) result[key] = value;
  return result;
}

export class MyriadGateway extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.agents = new Map();
    for (const device of DEVICES) {
      const socket = ctx.getWebSockets(`agent:${device}`).find(ws => ws.readyState === OPEN);
      if (socket) this.agents.set(device, socket);
    }
    this.pending = new Map();
    this.combinedSessions = new Map();
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/agent") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response("WebSocket upgrade required.", { status: 426 });
      const auth = request.headers.get("Authorization") || "";
      if (!constantTimeEqual(auth, `Bearer ${this.env.AGENT_SECRET || ""}`)) return new Response("Unauthorized.", { status: 401 });
      const device = url.searchParams.get("device") || "";
      if (!DEVICES.has(device)) return json({ error: "A valid device identity is required (phone or chromebook)." }, 400);
      const old = this.agents.get(device);
      if (old?.readyState === OPEN) { try { old.close(4001, "Replaced by a newer connection for this device."); } catch {} }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      server.binaryType = "arraybuffer";
      this.ctx.acceptWebSocket(server, [`agent:${device}`]);
      this.agents.set(device, server);
      return new Response(null, { status: 101, webSocket: client });
    }
    if (url.pathname === "/health") {
      const devices = {};
      for (const device of DEVICES) devices[device] = this.agents.get(device)?.readyState === OPEN;
      return json({ status: "ok", devices, agentConnected: Object.values(devices).some(Boolean) });
    }
    // One shared OAuth discovery surface and one multiplexed MCP endpoint.
    if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
      url.pathname = "/.well-known/oauth-protected-resource/mcp";
      return this.forward(request, url, "phone", "combined-resource");
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return this.forward(request, url, "phone", "combined-authorization");
    }
    // Keep the existing phone-named ChatGPT endpoint, but multiplex it across both devices.
    if (url.pathname === "/mcp" || url.pathname === "/phone/mcp") return this.handleCombined(request, url);
    if (url.pathname.startsWith("/oauth/") || ["/authorize", "/token", "/register", "/revoke"].includes(url.pathname)) {
      return this.forward(request, url, "phone");
    }

    // Path-aware OAuth discovery for the existing /phone/mcp connection.
    if (url.pathname === "/.well-known/oauth-protected-resource/phone/mcp") {
      const rewritten = new URL(url);
      rewritten.pathname = "/.well-known/oauth-protected-resource/mcp";
      return this.forward(request, rewritten, "phone", "combined-resource");
    }
    if (url.pathname === "/.well-known/oauth-authorization-server/phone") {
      const rewritten = new URL(url);
      rewritten.pathname = "/.well-known/oauth-authorization-server";
      return this.forward(request, rewritten, "phone", "combined-authorization");
    }

    let match = url.pathname.match(/^\/\.well-known\/oauth-protected-resource\/(phone|chromebook)(\/.*|$)/);
    if (match) {
      const device = match[1];
      url.pathname = "/.well-known/oauth-protected-resource" + (match[2] || "");
      return this.forward(request, url, device, "resource");
    }
    match = url.pathname.match(/^\/\.well-known\/oauth-authorization-server\/(phone|chromebook)(\/.*|$)/);
    if (match) {
      const device = match[1];
      url.pathname = "/.well-known/oauth-authorization-server" + (match[2] || "");
      return this.forward(request, url, device, "authorization");
    }
    match = url.pathname.match(/^\/(phone|chromebook)(\/.*|$)/);
    if (!match) return json({ error: "Use /phone/... or /chromebook/... to select an MC device." }, 404);
    const device = match[1];
    url.pathname = match[2] || "/";
    return this.forward(request, url, device);
  }

  async callBuffered(device, method, path, headers, bodyBytes = new Uint8Array(0)) {
    const socket = this.agents.get(device);
    if (!socket || socket.readyState !== OPEN) throw new Error(`Myriad Commander ${device} is offline.`);
    const id = crypto.randomUUID();
    const entry = { device, socket, buffered: true, chunks: [], status: 502, headers: {}, started: false,
      resolveDone: null, rejectDone: null, startTimer: null, idleTimer: null, cleanup: null };
    const done = new Promise((resolve, reject) => { entry.resolveDone = resolve; entry.rejectDone = reject; });
    const cleanup = () => { clearTimeout(entry.startTimer); clearTimeout(entry.idleTimer); this.pending.delete(id); };
    entry.cleanup = cleanup;
    entry.startTimer = setTimeout(() => { cleanup(); entry.rejectDone(new Error(`MC ${device} timed out.`)); }, START_TIMEOUT_MS);
    entry.idleTimer = setTimeout(() => { cleanup(); entry.rejectDone(new Error(`MC ${device} response stalled.`)); }, 300000);
    this.pending.set(id, entry);
    try {
      socket.send(encodeFrame({ type: "request", id, method, path, headers }, bodyBytes));
    } catch (error) { cleanup(); throw error; }
    return await done;
  }

  async handleCombined(request, url) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "POST, GET, DELETE, OPTIONS", "access-control-allow-headers": "Authorization, Content-Type, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-Id", "access-control-expose-headers": "Mcp-Session-Id, WWW-Authenticate", "access-control-max-age": "600", "cache-control": "no-store" } });
    if (!["POST", "GET", "DELETE"].includes(request.method)) return json({error:"Unsupported MCP method."},405);
    const externalId = request.headers.get("mcp-session-id");
    if (request.method === "POST") {
      let payload;
      try { payload = await request.json(); } catch { return json({error:"Invalid JSON-RPC body."},400); }
      if (Array.isArray(payload)) return json({error:"JSON-RPC batches are not supported by the combined endpoint."},400);
      if (!payload || typeof payload.method !== "string") return json({error:"Invalid JSON-RPC request."},400);
      const headers = cleanHeaders(request.headers);
      headers["content-type"] = "application/json";
      const send = async (device, sessionId, value) => {
        const h = {...headers};
        if (sessionId) h["mcp-session-id"] = sessionId; else delete h["mcp-session-id"];
        const bytes = new TextEncoder().encode(JSON.stringify(value));
        return this.callBuffered(device,"POST","/mcp",h,bytes);
      };
      const downstreamError = (device, operation, response) => {
        const detail = new TextDecoder().decode(response.body).slice(0, 2000);
        return json({error:`Myriad Commander ${device} ${operation} failed (HTTP ${response.status}).`,device,operation,downstreamStatus:response.status,detail},502);
      };
      if (payload.method === "initialize") {
        if (externalId) return json({error:"Initialize a new MCP session without Mcp-Session-Id."},400);
        let phone;
        try { phone = await send("phone",null,payload); }
        catch (error) { return json({error:"Phone MCP initialization failed.",device:"phone",detail:String(error)},502); }
        if (phone.status === 401) {
          const authHeaders = new Headers(phone.headers || {});
          const challengeKey = [...authHeaders.keys()].find(key => key.toLowerCase() === "www-authenticate");
          if (challengeKey) {
            const publicMetadata = new URL(request.url).origin + "/.well-known/oauth-protected-resource/mcp";
            authHeaders.set(challengeKey, authHeaders.get(challengeKey).replace(/resource_metadata="[^"]+"/, "resource_metadata=\"" + publicMetadata + "\""));
          }
          authHeaders.set("cache-control", "no-store");
          return new Response(phone.body, { status: 401, headers: authHeaders });
        }
        if (phone.status < 200 || phone.status >= 300) return downstreamError("phone","initialize",phone);
        const phoneSid = phone.headers["mcp-session-id"];
        if (!phoneSid) return json({error:"Phone did not return an MCP session ID."},502);
        // Keep OAuth/MCP initialization available when the optional Chromebook
        // backend is unhealthy. Tool discovery performs the strict Chromebook
        // check and reports its concrete failure instead of blocking connection
        // creation before ChatGPT can finish OAuth.
        let chromebookSid = null;
        if (this.agents.get("chromebook")?.readyState === OPEN) {
          try {
            const chromebook = await send("chromebook",null,payload);
            if (chromebook.status >= 200 && chromebook.status < 300) {
              chromebookSid = chromebook.headers["mcp-session-id"] || null;
            }
          } catch { /* tools/list will retry and return a diagnostic if needed */ }
        }
        const shared = crypto.randomUUID();
        const sessionState={phone:phoneSid,chromebook:chromebookSid,initialize:payload};
        this.combinedSessions.set(shared,sessionState);
        await this.ctx.storage.put("combined:"+shared,sessionState);
        const chosen = JSON.parse(new TextDecoder().decode(phone.body));
        return new Response(JSON.stringify(chosen),{status:200,headers:{"content-type":"application/json","cache-control":"no-store","mcp-session-id":shared}});
      }
      const sessions = await this.ctx.storage.get("combined:"+externalId) || this.combinedSessions.get(externalId);
      if (!sessions) return json({error:"Combined MCP session not found. Initialize a new session."},404);
      this.combinedSessions.set(externalId,sessions);
      if (payload.method === "tools/list") {
        const tools = [];
        // Phone is the primary MC endpoint. Chromebook is an optional backend:
        // its absence or initialization failure must never hide phone tools.
        for (const device of ["phone", "chromebook"]) {
          if (device === "chromebook" && !sessions.chromebook) {
            if (this.agents.get("chromebook")?.readyState !== OPEN) continue;
            try {
              const init = await send("chromebook",null,sessions.initialize);
              if (init.status < 200 || init.status >= 300) continue;
              sessions.chromebook = init.headers["mcp-session-id"] || null;
            } catch { continue; }
            if (!sessions.chromebook) continue;
          }
          if (!sessions[device]) {
            if (device === "phone") return json({error:"No phone MCP session exists during tool discovery.",device,operation:"tools/list"},502);
            continue;
          }
          let response;
          try { response = await send(device,sessions[device],payload); }
          catch (error) {
            if (device === "phone") return json({error:"Myriad Commander phone tools/list request failed.",device,operation:"tools/list",detail:String(error)},502);
            continue;
          }
          if (response.status < 200 || response.status >= 300) {
            if (device === "phone") return downstreamError(device,"tools/list",response);
            continue;
          }
          let data;
          try { data = JSON.parse(new TextDecoder().decode(response.body)); }
          catch (error) {
            if (device === "phone") return json({error:"Myriad Commander phone returned invalid JSON for tools/list.",device,detail:String(error)},502);
            continue;
          }
          if (!Array.isArray(data.result?.tools)) {
            if (device === "phone") return json({error:"Myriad Commander phone returned no tools array.",device,detail:JSON.stringify(data).slice(0,2000)},502);
            continue;
          }
          for (const tool of data.result.tools) tools.push({...tool,name:device+"__"+tool.name});
        }
        await this.ctx.storage.put("combined:"+externalId,sessions);
        return new Response(JSON.stringify({jsonrpc:"2.0",id:payload.id,result:{tools}}),{status:200,headers:{"content-type":"application/json","cache-control":"no-store","mcp-session-id":externalId}});
      }
      if (payload.method === "tools/call") {
        const name=payload.params?.name||"";
        const device=name.startsWith("phone__")?"phone":name.startsWith("chromebook__")?"chromebook":null;
        if(!device) return json({error:"Tool name must use phone__ or chromebook__ prefix."},400);
        if (!sessions[device]) return json({error:`No ${device} MCP session is available for this tool call.`,device},503);
        const forwarded={...payload,params:{...payload.params,name:name.slice(device.length+2)}};
        let r;
        try { r=await send(device,sessions[device],forwarded); }
        catch (error) { return json({error:`Myriad Commander ${device} tool call failed.`,device,detail:String(error)},502); }
        const outHeaders={"content-type":r.headers["content-type"]||"application/json","cache-control":"no-store","mcp-session-id":externalId};
        return new Response(r.body,{status:r.status,headers:outHeaders});
      }
      if(payload.method==="notifications/initialized") {
        const results = await Promise.all(["phone","chromebook"].filter(d=>sessions[d]).map(async d => {
          try { return await send(d,sessions[d],payload); }
          catch (error) { return {status:502,body:new TextEncoder().encode(String(error))}; }
        }));
        const failed = results.find(r=>r.status < 200 || r.status >= 300);
        if (failed) return json({error:"A device failed notifications/initialized.",detail:new TextDecoder().decode(failed.body).slice(0,1000)},502);
        return new Response(null,{status:202,headers:{"mcp-session-id":externalId}});
      }
      if(payload.method==="ping") {
        const r=await send("phone",sessions.phone,payload);
        return new Response(r.body,{status:r.status,headers:{"content-type":"application/json","mcp-session-id":externalId}});
      }
      const r=await send("phone",sessions.phone,payload);
      return new Response(r.body,{status:r.status,headers:{"content-type":r.headers["content-type"]||"application/json","mcp-session-id":externalId}});
    }
    const sessions=await this.ctx.storage.get("combined:"+externalId) || this.combinedSessions.get(externalId);
    if(!sessions) return json({error:"Combined MCP session not found."},404);
    this.combinedSessions.set(externalId,sessions);
    if(request.method==="DELETE") {
      await Promise.all(["phone","chromebook"].filter(d=>sessions[d]).map(d=>this.callBuffered(d,"DELETE","/mcp",{"mcp-session-id":sessions[d]}).catch(()=>null)));
      this.combinedSessions.delete(externalId);
      await this.ctx.storage.delete("combined:"+externalId);
      return new Response(null,{status:200});
    }
    const r=await this.callBuffered("phone","GET","/mcp",{"mcp-session-id":sessions.phone});
    return new Response(r.body,{status:r.status,headers:r.headers});
  }

  async forward(request, url, device, metadataKind = null) {
    const socket = this.agents.get(device);
    if (!socket || socket.readyState !== OPEN) return json({ error: `Myriad Commander ${device} is offline. Start its mcmd relay agent.`, device }, 503);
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
    const message = { type: "request", id, method: request.method, path: url.pathname + url.search, headers };
    let resolveStart, rejectStart;
    const started = new Promise((resolve, reject) => { resolveStart = resolve; rejectStart = reject; });
    const stream = new TransformStream();
    const writer = stream.writable.getWriter();
    const entry = { device, socket, writer, resolveStart, rejectStart, started: false, startTimer: null, idleTimer: null,
      idleTimeoutMs: request.method === "GET" ? 24 * 60 * 60 * 1000 : 300_000, abortHandler: null, cleanup: null,
      metadataKind, metadataChunks: metadataKind ? [] : null, requestUrl: request.url };
    const clearEntry = () => {
      clearTimeout(entry.startTimer); clearTimeout(entry.idleTimer); this.pending.delete(id);
      if (entry.abortHandler) request.signal.removeEventListener("abort", entry.abortHandler);
    };
    entry.startTimer = setTimeout(() => {
      if (!entry.started) { clearEntry(); rejectStart(new Error("MC did not respond within 120 seconds.")); void writer.abort().catch(() => {});
        try { if (socket.readyState === OPEN) socket.send(encodeFrame({ type: "cancel", id })); } catch {} }
    }, START_TIMEOUT_MS);
    const resetIdleTimer = () => {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = setTimeout(() => { clearEntry(); void writer.abort(new Error("MC response stream was idle for too long.")).catch(() => {});
        try { if (socket.readyState === OPEN) socket.send(encodeFrame({ type: "cancel", id })); } catch {} }, entry.idleTimeoutMs);
    };
    entry.resetIdleTimer = resetIdleTimer; entry.cleanup = clearEntry; this.pending.set(id, entry);
    entry.abortHandler = () => {
      clearEntry(); try { if (socket.readyState === OPEN) socket.send(encodeFrame({ type: "cancel", id })); } catch {}
      if (!entry.started) rejectStart(new Error("Client disconnected.")); void writer.abort().catch(() => {});
    };
    if (request.signal.aborted) entry.abortHandler(); else request.signal.addEventListener("abort", entry.abortHandler, { once: true });
    try { socket.send(encodeFrame(message, body)); } catch { clearEntry(); rejectStart(new Error("MC relay connection is unavailable.")); }
    try {
      const result = await started;
      const responseHeaders = new Headers(result.headers); responseHeaders.set("cache-control", "no-store");
      if (metadataKind) responseHeaders.set("content-type", "application/json; charset=utf-8");
      if ([204, 205, 304].includes(result.status)) { clearEntry(); void writer.close().catch(() => {}); return new Response(null, { status: result.status, headers: responseHeaders }); }
      return new Response(stream.readable, { status: result.status, headers: responseHeaders });
    } catch (error) { clearEntry(); return json({ error: error instanceof Error ? error.message : "MC relay failed." }, 502); }
  }

  async webSocketMessage(socket, message) { await this.onAgentMessage(socket, message); }
  webSocketClose(socket) { this.onAgentClose(socket); }
  webSocketError(socket) { this.onAgentClose(socket); }

  async onAgentMessage(socket, raw) {
    let decoded;
    try { decoded = decodeFrame(raw); } catch (error) { console.error("MC relay frame decode failed", String(error)); return; }
    const { message, body } = decoded;
    const entry = this.pending.get(message.id);
    if (!entry || entry.socket !== socket) return;
    if (message.type === "response-start") {
      if (entry.started) return;
      entry.started = true; clearTimeout(entry.startTimer);
      if (!entry.buffered && message.headers && typeof message.headers === "object") {
        const challengeKey = Object.keys(message.headers).find(key => key.toLowerCase() === "www-authenticate");
        if (challengeKey && typeof message.headers[challengeKey] === "string") {
          const publicOrigin = new URL(entry.requestUrl).origin;
          const resourcePath = entry.metadataKind?.startsWith("combined")
            ? "/.well-known/oauth-protected-resource/mcp"
            : `/.well-known/oauth-protected-resource/${entry.device}/mcp`;
          message.headers[challengeKey] = message.headers[challengeKey].replace(
            /resource_metadata="[^"]+"/,
            `resource_metadata="${publicOrigin}${resourcePath}"`
          );
        }
      }
      if (entry.buffered) {
        entry.status = Number.isInteger(message.status) ? message.status : 502;
        entry.headers = message.headers && typeof message.headers === "object" ? message.headers : {};
        clearTimeout(entry.idleTimer);
        entry.idleTimer = setTimeout(() => { entry.cleanup(); entry.rejectDone(new Error("MC buffered response stalled.")); }, 300000);
      } else {
        entry.resetIdleTimer();
        entry.resolveStart({ status: Number.isInteger(message.status) && message.status >= 200 && message.status <= 599 ? message.status : 502,
          headers: message.headers && typeof message.headers === "object" ? message.headers : {} });
      }
    } else if (message.type === "response-chunk") {
      if (!entry.started || body.byteLength === 0) return;
      if (entry.buffered) {
        entry.chunks.push(new Uint8Array(body));
      } else {
        entry.resetIdleTimer();
        if (entry.metadataKind) entry.metadataChunks.push(new Uint8Array(body));
        else { try { await entry.writer.write(body); } catch { entry.cleanup(); } }
      }
    } else if (message.type === "response-end") {
      if (entry.buffered) {
        const size=entry.chunks.reduce((n,p)=>n+p.byteLength,0);
        const bytes=new Uint8Array(size); let offset=0;
        for(const part of entry.chunks){bytes.set(part,offset);offset+=part.byteLength;}
        entry.cleanup(); entry.resolveDone({status:entry.status,headers:entry.headers,body:bytes});
        return;
      }
      entry.cleanup();
      if (entry.metadataKind) {
        try {
          const size = entry.metadataChunks.reduce((n, part) => n + part.byteLength, 0);
          const bytes = new Uint8Array(size); let offset = 0;
          for (const part of entry.metadataChunks) { bytes.set(part, offset); offset += part.byteLength; }
          const data = JSON.parse(new TextDecoder().decode(bytes));
          const origin = new URL(entry.requestUrl).origin;
          const deviceBase = entry.metadataKind.startsWith("combined") ? origin : origin + "/" + entry.device;
          if (entry.metadataKind === "resource" || entry.metadataKind === "combined-resource") {
            data.resource = entry.metadataKind === "combined-resource" ? origin + "/mcp" : deviceBase + "/mcp";
            data.authorization_servers = [deviceBase];
          } else {
            data.issuer = deviceBase;
            for (const key of ["authorization_endpoint", "token_endpoint", "revocation_endpoint", "registration_endpoint"]) {
              if (typeof data[key] === "string") {
                const endpoint = new URL(data[key], origin);
                // Local MCP servers advertise loopback OAuth URLs. Rewrite both
                // the path AND authority so remote clients never receive localhost.
                const publicUrl = new URL(origin);
                endpoint.protocol = publicUrl.protocol;
                endpoint.hostname = publicUrl.hostname;
                endpoint.port = "";
                if (!entry.metadataKind.startsWith("combined") && !endpoint.pathname.startsWith("/" + entry.device + "/")) endpoint.pathname = "/" + entry.device + endpoint.pathname;
                data[key] = endpoint.toString();
              }
            }
          }
          await entry.writer.write(new TextEncoder().encode(JSON.stringify(data)));
        } catch (error) { console.error("OAuth metadata rewrite failed", String(error)); }
      }
      try { await entry.writer.close(); } catch {}
    } else if (message.type === "error") {
      entry.cleanup(); const error = new Error(typeof message.message === "string" ? message.message : "MC relay error.");
      if (entry.buffered) entry.rejectDone(error);
      else if (!entry.started) entry.rejectStart(error); else try { await entry.writer.abort(error); } catch {}
    }
  }

  onAgentClose(socket) {
    for (const [device, current] of this.agents) if (current === socket) this.agents.delete(device);
    for (const [id, entry] of this.pending) {
      if (entry.socket !== socket) continue;
      entry.cleanup(); const error = new Error(`MC ${entry.device} device disconnected.`);
      if (entry.buffered) entry.rejectDone(error);
      else if (!entry.started) entry.rejectStart(error); else void entry.writer.abort(error).catch(() => {});
    }
  }
}

export class MyriadGatewayV2 extends MyriadGateway {}
export class MyriadGatewayV3 extends MyriadGateway {}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/icon.svg" && env.ASSETS) return env.ASSETS.fetch(request);
    const id = env.MC_GATEWAY.idFromName("myriad-personal");
    return env.MC_GATEWAY.get(id).fetch(request);
  },
};
