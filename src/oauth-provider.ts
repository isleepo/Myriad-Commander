import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import type { Response } from 'express';
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type {
  AuthorizationParams,
  OAuthServerProvider,
} from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';

interface PendingAuthorization {
  client: OAuthClientInformationFull;
  redirectUri: string;
  state?: string;
  codeChallenge: string;
  scopes: string[];
  resource?: URL;
  expiresAt: number;
}
interface AuthorizationCode extends PendingAuthorization { clientId: string }
interface StoredToken {
  clientId: string;
  scopes: string[];
  resource?: URL;
  expiresAt: number;
  refreshToken?: string;
}

const pending = new Map<string, PendingAuthorization>();
const codes = new Map<string, AuthorizationCode>();
const approvedRedirects = new Map<string, { redirect: string; expiresAt: number }>();
const CODE_TTL_MS = 15 * 60_000;
const ACCESS_TTL_SECONDS = 60 * 60;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60_000;

function html(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
}
function randomToken(): string { return randomBytes(32).toString('base64url'); }
function tokenKey(token: string): string { return createHash('sha256').update(token).digest('hex'); }

export function createMyriadOAuthProvider(storePath = join(homedir(), '.myriad-commander', 'oauth-store.json')): OAuthServerProvider & {
  approve(nonce: string): { redirect: string } | null;
} {
  const clients = new Map<string, OAuthClientInformationFull>();
  const trustedClients = new Set<string>();
  const accessTokens = new Map<string, StoredToken>();
  const refreshTokens = new Map<string, StoredToken>();

  const persistState = () => {
    mkdirSync(dirname(storePath), { recursive: true, mode: 0o700 });
    const serializeTokens = (entries: Map<string, StoredToken>) => [...entries.entries()].map(([key, value]) => [key, {
      ...value,
      resource: value.resource?.href,
    }]);
    const state = JSON.stringify({
      version: 1,
      clients: [...clients.values()],
      trustedClients: [...trustedClients],
      accessTokens: serializeTokens(accessTokens),
      refreshTokens: serializeTokens(refreshTokens),
    });
    const temporary = `${storePath}.${process.pid}.tmp`;
    writeFileSync(temporary, state, { mode: 0o600 });
    chmodSync(temporary, 0o600);
    renameSync(temporary, storePath);
    chmodSync(storePath, 0o600);
  };

  // Keep client registrations and hashed OAuth credentials across MC restarts.
  // Raw access/refresh tokens are never written to disk.
  try {
    const state = JSON.parse(readFileSync(storePath, 'utf8')) as {
      version?: number;
      clients?: OAuthClientInformationFull[];
      trustedClients?: string[];
      accessTokens?: Array<[string, Omit<StoredToken, 'resource'> & { resource?: string }]>;
      refreshTokens?: Array<[string, Omit<StoredToken, 'resource'> & { resource?: string }]>;
    };
    if (state.version === 1) {
      for (const client of state.clients || []) {
        if (client && typeof client.client_id === 'string' && Array.isArray(client.redirect_uris)) clients.set(client.client_id, client);
      }
      for (const clientId of state.trustedClients || []) if (typeof clientId === 'string' && clients.has(clientId)) trustedClients.add(clientId);
      const restoreTokens = (entries: typeof state.accessTokens, target: Map<string, StoredToken>) => {
        for (const entry of entries || []) {
          if (!Array.isArray(entry) || typeof entry[0] !== 'string') continue;
          const [key, value] = entry;
          if (!value || typeof value.clientId !== 'string' || !Array.isArray(value.scopes) || typeof value.expiresAt !== 'number') continue;
          target.set(key, { ...value, resource: value.resource ? new URL(value.resource) : undefined });
        }
      };
      restoreTokens(state.accessTokens, accessTokens);
      restoreTokens(state.refreshTokens, refreshTokens);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      // A malformed store must not silently grant access; start with an empty
      // registry and leave the damaged file available for manual recovery.
    }
  }

  const issueTokens = (clientId: string, scopes: string[], resource?: URL): OAuthTokens => {
    const access = randomToken();
    const refresh = randomToken();
    const now = Date.now();
    const refreshHash = tokenKey(refresh);
    accessTokens.set(tokenKey(access), { clientId, scopes, resource, expiresAt: now + ACCESS_TTL_SECONDS * 1000, refreshToken: refreshHash });
    refreshTokens.set(refreshHash, { clientId, scopes, resource, expiresAt: now + REFRESH_TTL_MS });
    persistState();
    return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL_SECONDS, refresh_token: refresh, scope: scopes.join(' ') };
  };

  const clientsStore = {
    getClient(clientId: string) { return clients.get(clientId); },
    registerClient(client: OAuthClientInformationFull) {
      clients.set(client.client_id, client);
      persistState();
      return client;
    },
  };

  const provider: OAuthServerProvider & { approve(nonce: string): { redirect: string } | null } = {
    clientsStore,
    async authorize(client, params: AuthorizationParams, res: Response) {
      const record: PendingAuthorization = {
        client,
        redirectUri: params.redirectUri,
        state: params.state,
        codeChallenge: params.codeChallenge,
        scopes: [...new Set([...(params.scopes ?? []), 'mcp:tools'])],
        resource: params.resource,
        expiresAt: Date.now() + CODE_TTL_MS,
      };
      if (trustedClients.has(client.client_id)) {
        const code = randomToken();
        codes.set(code, { ...record, clientId: client.client_id });
        const callback = new URL(record.redirectUri);
        callback.searchParams.set('code', code);
        if (record.state) callback.searchParams.set('state', record.state);
        res.setHeader('Cache-Control', 'no-store');
        res.redirect(302, callback.href);
        return;
      }
      const nonce = randomToken();
      pending.set(nonce, record);
      const clientName = html(client.client_name || 'Connected application');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
      res.status(200).type('html').send(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Authorize Myriad Commander</title><style>body{font:16px system-ui;max-width:34rem;margin:12vh auto;padding:1.5rem;background:#111;color:#eee}main{border:1px solid #444;border-radius:14px;padding:1.5rem}button{padding:.8rem 1.2rem;border:0;border-radius:8px;background:#eee;color:#111;font-weight:700}small{color:#aaa}</style><main><h1>Authorize Myriad Commander</h1><p><b>${clientName}</b> is requesting access to your Myriad Commander tools.</p><p>This grants the requesting application access to files, processes, and other tools available through Myriad Commander.</p><form method="post" action="/oauth/approve"><input type="hidden" name="nonce" value="${nonce}"><button type="submit">Approve connection</button></form><small>After approval, this application is remembered on this device. You can revoke its access by clearing MC's OAuth trust store.</small></main></html>`);
    },
    async challengeForAuthorizationCode(_client, authorizationCode) {
      const record = codes.get(authorizationCode);
      if (!record || record.expiresAt < Date.now()) throw new Error('Authorization code is invalid or expired.');
      return record.codeChallenge;
    },
    async exchangeAuthorizationCode(client, authorizationCode, _codeVerifier, redirectUri, resource) {
      const record = codes.get(authorizationCode);
      if (!record || record.expiresAt < Date.now() || record.clientId !== client.client_id) throw new Error('Authorization code is invalid or expired.');
      if (redirectUri !== record.redirectUri) throw new Error('Redirect URI mismatch.');
      if (record.resource && (!resource || record.resource.href !== resource.href)) throw new Error('Resource mismatch.');
      codes.delete(authorizationCode);
      return issueTokens(client.client_id, record.scopes, record.resource || resource);
    },
    async exchangeRefreshToken(client, refreshToken, scopes, resource) {
      const refreshHash = tokenKey(refreshToken);
      const record = refreshTokens.get(refreshHash);
      if (!record || record.expiresAt < Date.now() || record.clientId !== client.client_id) throw new Error('Refresh token is invalid or expired.');
      if (record.resource && (!resource || record.resource.href !== resource.href)) throw new Error('Resource mismatch.');
      refreshTokens.delete(refreshHash);
      return issueTokens(client.client_id, scopes?.length ? scopes : record.scopes, record.resource || resource);
    },
    async verifyAccessToken(token): Promise<AuthInfo> {
      const key = tokenKey(token);
      const record = accessTokens.get(key);
      if (!record || record.expiresAt < Date.now()) {
        accessTokens.delete(key);
        persistState();
        throw new Error('Access token is invalid or expired.');
      }
      return { token, clientId: record.clientId, scopes: record.scopes, expiresAt: Math.floor(record.expiresAt / 1000), resource: record.resource };
    },
    async revokeToken(_client, request: OAuthTokenRevocationRequest) {
      const key = tokenKey(request.token);
      accessTokens.delete(key);
      refreshTokens.delete(key);
      persistState();
    },
    approve(nonce: string) {
      const now = Date.now();
      const prior = approvedRedirects.get(nonce);
      if (prior && prior.expiresAt > now) {
        console.info('[oauth-approval] duplicate approval replayed safely');
        return { redirect: prior.redirect };
      }
      if (prior) approvedRedirects.delete(nonce);
      const record = pending.get(nonce);
      if (!record) { console.warn('[oauth-approval] denial reason=nonce-not-found'); return null; }
      if (record.expiresAt < now) { pending.delete(nonce); console.warn('[oauth-approval] denial reason=nonce-expired'); return null; }
      pending.delete(nonce);
      trustedClients.add(record.client.client_id);
      persistState();
      const code = randomToken();
      codes.set(code, { ...record, clientId: record.client.client_id });
      const callback = new URL(record.redirectUri);
      callback.searchParams.set('code', code);
      if (record.state) callback.searchParams.set('state', record.state);
      const redirect = callback.href;
      approvedRedirects.set(nonce, { redirect, expiresAt: Math.min(record.expiresAt, now + CODE_TTL_MS) });
      return { redirect };
    },
  };

  const originalApprove = provider.approve;
  provider.approve = (nonce) => {
    const now = Date.now();
    for (const [key, value] of pending) if (value.expiresAt < now) pending.delete(key);
    for (const [key, value] of codes) if (value.expiresAt < now) codes.delete(key);
    for (const [key, value] of approvedRedirects) if (value.expiresAt < now) approvedRedirects.delete(key);
    let changed = false;
    for (const [key, value] of accessTokens) if (value.expiresAt < now) { accessTokens.delete(key); changed = true; }
    for (const [key, value] of refreshTokens) if (value.expiresAt < now) { refreshTokens.delete(key); changed = true; }
    if (changed) persistState();
    return originalApprove(nonce);
  };
  return provider;
}

export function oauthResourceChallenge(metadataUrl: string, error = 'invalid_token'): string {
  return `Bearer resource_metadata="${metadataUrl}", error="${error}", error_description="A valid OAuth access token is required."`;
}
