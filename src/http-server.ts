import { createServer, type Server as HttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import express, { type Request, type Response } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { createHttpSessionServer } from './server.js';
import { logger } from './utils/logger.js';
import { createMyriadOAuthProvider, oauthResourceChallenge } from './oauth-provider.js';

function readConfig() {
  const token = process.env.MYRIAD_MCP_TOKEN?.trim() || '';
  if (Buffer.byteLength(token) < 32) {
    throw new Error('HTTP MCP mode requires MYRIAD_MCP_TOKEN with at least 32 characters. Generate one with: openssl rand -hex 32');
  }
  const host = process.env.MYRIAD_MCP_HOST?.trim() || '127.0.0.1';
  const port = Number.parseInt(process.env.MYRIAD_MCP_PORT || '8765', 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('MYRIAD_MCP_PORT must be an integer between 0 and 65535.');
  const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  if (!loopback && process.env.MYRIAD_MCP_ALLOW_REMOTE_BIND !== '1') {
    throw new Error('Myriad Commander HTTP mode binds to loopback by default. Set MYRIAD_MCP_ALLOW_REMOTE_BIND=1 only when you intentionally need a non-loopback bind.');
  }
  const maxRequestBodyBytes = Number.parseInt(process.env.MYRIAD_MCP_MAX_BODY_BYTES || String(25 * 1024 * 1024), 10);
  if (!Number.isSafeInteger(maxRequestBodyBytes) || maxRequestBodyBytes < 1024 || maxRequestBodyBytes > 100 * 1024 * 1024) {
    throw new Error('MYRIAD_MCP_MAX_BODY_BYTES must be between 1024 and 104857600.');
  }
  const allowedOrigins = new Set((process.env.MYRIAD_MCP_ALLOWED_ORIGINS || '').split(',').map((origin) => origin.trim()).filter(Boolean));
  const configuredPublicUrl = process.env.MYRIAD_MCP_PUBLIC_URL?.trim();
  const publicBaseUrl = configuredPublicUrl ? new URL(configuredPublicUrl) : new URL(`http://${host === '::1' ? '[::1]' : host}:${port}`);
  if (publicBaseUrl.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(publicBaseUrl.hostname)) {
    throw new Error('MYRIAD_MCP_PUBLIC_URL must use HTTPS unless it is a loopback URL.');
  }
  publicBaseUrl.pathname = '/';
  publicBaseUrl.search = '';
  publicBaseUrl.hash = '';
  return { token: Buffer.from(token), host, port, allowedOrigins, maxRequestBodyBytes, publicBaseUrl };
}

function safeEqual(supplied: string, expected: Buffer): boolean {
  const value = Buffer.from(supplied);
  return value.length === expected.length && timingSafeEqual(value, expected);
}
function sendError(response: ServerResponse, status: number, message: string): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  response.end(JSON.stringify({ error: message }));
}

export async function startHttpMcpServer(): Promise<HttpServer> {
  const config = readConfig();
  process.env.MYRIAD_MCP_HTTP_SERVER = 'true';
  const issuerUrl = config.publicBaseUrl;
  const resourceUrl = new URL('/mcp', issuerUrl);
  const metadataUrl = getOAuthProtectedResourceMetadataUrl(resourceUrl);
  const oauth = createMyriadOAuthProvider();

  let shuttingDown = false;
  const sessions = new Map<string, { transport: StreamableHTTPServerTransport; server: ReturnType<typeof createHttpSessionServer> }>();
  const createSession = async (): Promise<StreamableHTTPServerTransport> => {
    const sessionServer = createHttpSessionServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      enableJsonResponse: true,
      maxRequestBodySize: config.maxRequestBodyBytes,
      onsessioninitialized: (sessionId) => {
        sessions.set(sessionId, { transport, server: sessionServer });
      },
    });
    const onClose = transport.onclose;
    transport.onclose = () => {
      onClose?.();
      const sessionId = transport.sessionId;
      if (sessionId) sessions.delete(sessionId);
    };
    await sessionServer.connect(transport);
    return transport;
  };

  const app = express();
  app.disable('x-powered-by');
  // cloudflared is the sole reverse proxy; trust its forwarded client address
  // so OAuth endpoint rate limits are per remote client, not per local tunnel.
  app.set('trust proxy', 1);

  // OAuth consent is separate from the legacy local bearer token. The first
  // explicit browser consent trusts this registered client for future reconnects.
  const approvalAttempts = new Map<string, { count: number; resetAt: number }>();
  app.post('/oauth/approve', express.urlencoded({ extended: false, limit: '4kb' }), (request: Request, response: Response) => {
    const ip = request.ip || request.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const attempt = approvalAttempts.get(ip);
    if (attempt && attempt.resetAt > now && attempt.count >= 8) {
      response.status(429).type('text').send('Too many approval attempts. Wait 15 minutes and try again.');
      return;
    }
    const nextAttempt = !attempt || attempt.resetAt <= now ? { count: 1, resetAt: now + 15 * 60_000 } : { ...attempt, count: attempt.count + 1 };
    approvalAttempts.set(ip, nextAttempt);
    const nonce = typeof request.body?.nonce === 'string' ? request.body.nonce : '';
    logger.info(`[oauth-approval] POST received; nonce=${nonce ? 'present' : 'missing'}; contentType=${request.headers['content-type'] || 'missing'}; attempt=${nextAttempt.count}`);
    const result = oauth.approve(nonce);
    logger.info(`[oauth-approval] decision=${result ? 'approved' : 'denied'}`);
    if (!result) {
      response.status(403).setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0').type('html').send('<!doctype html><html><meta charset="utf-8"><title>Authorization expired</title><h1>Authorization expired</h1><p>This approval request expired or was already used. Return to the requesting application and start a fresh connection.</p></html>');
      return;
    }
    // Some embedded OAuth webviews keep displaying the consent page after a
    // POST/303 even though the approval was persisted. Return a tiny
    // no-store handoff page that explicitly navigates to the registered
    // callback with GET; meta refresh is the fallback if script is disabled.
    const callback = new URL(result.redirect);
    logger.info(`[oauth-approval] redirect host=${callback.host} path=${callback.pathname} state=${callback.searchParams.has('state') ? 'present' : 'absent'} code=present`);
    const scriptNonce = randomBytes(18).toString('base64url');
    const scriptUrl = JSON.stringify(result.redirect).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
    const htmlUrl = result.redirect.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    response.status(200).type('html').set({
      'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
      Pragma: 'no-cache',
      Expires: '0',
      'Surrogate-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${scriptNonce}'; base-uri 'none'; frame-ancestors 'none'`,
    }).send(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="0;url=${htmlUrl}"><title>Opening connected application</title><p>Approval successful. Continuing to the connected application…</p><p><a href="${htmlUrl}">Continue</a></p><script nonce="${scriptNonce}">window.location.replace(${scriptUrl});</script></html>`);
    approvalAttempts.delete(ip);
  });

  // Record OAuth endpoint outcomes without logging codes, tokens, client IDs, or request bodies.
  app.use((request: Request, response: Response, next: () => void) => {
    const path = request.path;
    if (!['/authorize', '/token', '/register', '/revoke'].includes(path)) { next(); return; }
    const startedAt = Date.now();
    response.on('finish', () => {
      logger.info('[oauth-http] method=' + request.method + ' path=' + path + ' status=' + response.statusCode + ' durationMs=' + (Date.now() - startedAt) + ' contentType=' + (request.headers['content-type'] || 'missing'));
    });
    next();
  });

  app.use(mcpAuthRouter({
    provider: oauth,
    issuerUrl,
    baseUrl: issuerUrl,
    resourceServerUrl: resourceUrl,
    scopesSupported: ['mcp:tools', 'offline_access'],
    resourceName: 'Myriad Commander',
    clientRegistrationOptions: { clientSecretExpirySeconds: 0 },
  }));

  app.all('/mcp', async (request: Request, response: Response) => {
    const req = request as unknown as IncomingMessage;
    const res = response as unknown as ServerResponse;
    const origin = request.headers.origin;
    if (origin && !config.allowedOrigins.has(origin)) {
      sendError(res, 403, 'Origin is not allowed. Add it to MYRIAD_MCP_ALLOWED_ORIGINS.');
      return;
    }
    if (origin) {
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('access-control-expose-headers', 'Mcp-Session-Id, WWW-Authenticate');
      res.setHeader('vary', 'Origin');
    }
    if (request.method === 'OPTIONS') {
      if (!origin) { sendError(res, 403, 'Cross-origin requests require an allowed Origin.'); return; }
      res.writeHead(204, {
        'access-control-allow-origin': origin,
        'access-control-allow-methods': 'POST, GET, DELETE, OPTIONS',
        'access-control-allow-headers': 'Authorization, Content-Type, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-Id',
        'access-control-expose-headers': 'Mcp-Session-Id, WWW-Authenticate',
        'access-control-max-age': '600',
        vary: 'Origin',
      });
      res.end();
      return;
    }
    if (!['POST', 'GET', 'DELETE'].includes(request.method || '')) {
      res.setHeader('allow', 'POST, GET, DELETE, OPTIONS');
      sendError(res, 405, 'Unsupported HTTP method for the MCP endpoint.');
      return;
    }

    const authorization = request.headers.authorization;
    const bearer = typeof authorization === 'string' && authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
    let isAuthorized = bearer.length > 0 && safeEqual(bearer, config.token);
    if (!isAuthorized && bearer) {
      try {
        const authInfo = await oauth.verifyAccessToken(bearer);
        isAuthorized = authInfo.resource?.href === resourceUrl.href && authInfo.scopes.includes('mcp:tools');
      } catch { isAuthorized = false; }
    }
    if (!isAuthorized) {
      res.setHeader('www-authenticate', oauthResourceChallenge(metadataUrl, bearer ? 'invalid_token' : 'invalid_request'));
      sendError(res, 401, 'Authentication required. Connect with OAuth 2.1, or use the local bearer token for legacy clients.');
      return;
    }

    try {
      const sessionId = request.headers['mcp-session-id'];
      if (request.method === 'POST' && !sessionId) {
        // Each initialize request receives its own MCP Server + transport.
        // Never close or replace another client's live session.
        const transport = await createSession();
        await transport.handleRequest(req, res);
        return;
      }

      if (typeof sessionId !== 'string' || !sessionId) {
        sendError(res, 400, 'Mcp-Session-Id is required after initialization.');
        return;
      }
      const session = sessions.get(sessionId);
      if (!session) {
        sendError(res, 404, 'MCP session not found. Initialize a new session.');
        return;
      }
      await session.transport.handleRequest(req, res);
      if (request.method === 'DELETE' && sessions.has(sessionId)) {
        sessions.delete(sessionId);
      }
    } catch (error) {
      logger.error(`HTTP MCP request failed: ${error instanceof Error ? error.message : String(error)}`);
      if (!res.headersSent) sendError(res, 500, 'MCP request failed.');
      else res.destroy();
    }
  });

  const httpServer = createServer(app);
  httpServer.headersTimeout = 15_000;
  httpServer.requestTimeout = 300_000;
  httpServer.keepAliveTimeout = 5_000;
  httpServer.maxHeadersCount = 100;
  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(config.port, config.host, () => { httpServer.removeListener('error', reject); resolve(); });
  });
  const address = httpServer.address();
  const actualPort = address && typeof address === 'object' ? address.port : config.port;
  logger.info(`Myriad Commander OAuth-protected HTTP MCP listening on http://${config.host}:${actualPort}/mcp; public issuer ${issuerUrl.href}`);

  const shutdown = () => {
    shuttingDown = true;
    const activeSessions = [...sessions.values()];
    sessions.clear();
    void Promise.allSettled(activeSessions.map(async ({ transport, server: sessionServer }) => {
      await transport.close();
      await sessionServer.close();
    })).then(() => new Promise<void>((resolve) => httpServer.close(() => resolve()))).catch(() => undefined);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  return httpServer;
}
