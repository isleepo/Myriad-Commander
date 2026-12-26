import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
async function reservePort() {
  const listener = net.createServer();
  await new Promise((resolve, reject) => { listener.once('error', reject); listener.listen(0, '127.0.0.1', resolve); });
  const address = listener.address();
  if (!address || typeof address === 'string') throw new Error('Could not reserve a local TCP port.');
  await new Promise((resolve) => listener.close(() => resolve()));
  return address.port;
}
function waitForClose(child) {
  return new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
}

test('HTTP MCP supports OAuth 2.1 discovery, DCR, owner approval, PKCE, refresh, and tool calls', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myriad-http-oauth-'));
  const home = path.join(dir, 'home');
  await fs.mkdir(home);
  const port = await reservePort();
  const origin = `http://127.0.0.1:${port}`;
  const endpoint = `${origin}/mcp`;
  const legacyToken = randomBytes(32).toString('hex');
  const childEnv = { ...process.env, HOME: home, MYRIAD_MCP_TOKEN: legacyToken, MYRIAD_MCP_PUBLIC_URL: origin, MYRIAD_MCP_PORT: String(port) };
  let stderr = '';
  const launchServer = () => {
    const childProcess = spawn(process.execPath, [path.join(projectRoot, 'dist/index.js'), 'serve'], {
      cwd: projectRoot, env: childEnv, stdio: ['ignore', 'ignore', 'pipe'],
    });
    childProcess.stderr?.on('data', (chunk) => { stderr += chunk.toString(); });
    return childProcess;
  };
  let child = launchServer();
  const clients = [];
  try {
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      if (child.exitCode !== null) throw new Error(`HTTP MCP exited early: ${stderr.slice(-1200)}`);
      try {
        const response = await fetch(`${origin}/.well-known/oauth-authorization-server`);
        if (response.status === 200) { ready = true; break; }
      } catch { /* listener not ready */ }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(ready, `OAuth metadata did not become ready: ${stderr.slice(-1200)}`);

    const metadata = await (await fetch(`${origin}/.well-known/oauth-authorization-server`)).json();
    assert.equal(metadata.issuer, `${origin}/`);
    assert.equal(metadata.authorization_endpoint, `${origin}/authorize`);
    assert.equal(metadata.token_endpoint, `${origin}/token`);
    assert.equal(metadata.registration_endpoint, `${origin}/register`);
    assert.deepEqual(metadata.code_challenge_methods_supported, ['S256']);
    const resourceMetadata = await (await fetch(`${origin}/.well-known/oauth-protected-resource/mcp`)).json();
    assert.equal(resourceMetadata.resource, endpoint);
    assert.deepEqual(resourceMetadata.authorization_servers, [`${origin}/`]);

    const registration = await fetch(`${origin}/register`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        redirect_uris: ['http://127.0.0.1:45678/callback'],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        client_name: 'Myriad OAuth integration test',
      }),
    });
    assert.equal(registration.status, 201);
    const clientInfo = await registration.json();
    assert.ok(clientInfo.client_id);

    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const authorizeUrl = new URL(`${origin}/authorize`);
    authorizeUrl.search = new URLSearchParams({
      client_id: clientInfo.client_id,
      response_type: 'code',
      redirect_uri: 'http://127.0.0.1:45678/callback',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: endpoint,
      state: 'oauth-test-state',
      scope: 'mcp:tools',
    }).toString();
    const authorizePage = await fetch(authorizeUrl);
    assert.equal(authorizePage.status, 200);
    const page = await authorizePage.text();
    const nonce = page.match(/name="nonce" value="([^"]+)"/)?.[1];
    assert.ok(nonce, 'approval page should include one-time nonce');
    assert.doesNotMatch(page, /approval.key|approval_key|password/i);
    assert.match(page, /Approve connection/);
    assert.match(page, /This grants the requesting application access/);
    assert.match(page, /this application is remembered/);
    assert.doesNotMatch(page, /ChatGPT/i, 'consent page must not hard-code a specific client brand');

    const approved = await fetch(`${origin}/oauth/approve`, {
      method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ nonce }).toString(),
    });
    assert.equal(approved.status, 200, 'approval POST should return an automatic callback handoff page for embedded webviews');
    assert.match(approved.headers.get('cache-control') || '', /no-store/);
    assert.match(approved.headers.get('content-security-policy') || '', /script-src 'nonce-/);
    const approvalHandoff = await approved.text();
    assert.match(approvalHandoff, /window\.location\.replace\(/, 'handoff should navigate automatically');
    assert.match(approvalHandoff, /http-equiv=\"refresh\"/, 'handoff should include a no-script redirect fallback');
    assert.match(approvalHandoff, /href=\"http:\/\/127\.0\.0\.1:45678\/callback\?/, 'handoff should expose the validated callback as a fallback link');
    const callbackMatch = approvalHandoff.match(/href=\"(http:\/\/127\.0\.0\.1:45678\/callback\?[^\"]+)/);
    assert.ok(callbackMatch, 'handoff should contain the registered callback URL');
    const replayedApproval = await fetch(`${origin}/oauth/approve`, {
      method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ nonce }).toString(),
    });
    assert.equal(replayedApproval.status, 200, 'replayed approval should return the same handoff page');
    const replayedHandoff = await replayedApproval.text();
    assert.match(replayedHandoff, /window\.location\.replace\(/);
    assert.equal(replayedHandoff.match(/href=\"(http:\/\/127\.0\.0\.1:45678\/callback\?[^\"]+)/)?.[1], callbackMatch[1]);

    const callback = new URL(callbackMatch[1].replace(/&amp;/g, '&'));
    assert.equal(callback.origin, 'http://127.0.0.1:45678');
    assert.equal(callback.searchParams.get('state'), 'oauth-test-state');
    const code = callback.searchParams.get('code');
    assert.ok(code);

    const tokenResponse = await fetch(`${origin}/token`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', client_id: clientInfo.client_id, code, code_verifier: verifier, redirect_uri: 'http://127.0.0.1:45678/callback', resource: endpoint }).toString(),
    });
    assert.equal(tokenResponse.status, 200);
    const tokens = await tokenResponse.json();
    assert.equal(tokens.token_type, 'Bearer');
    assert.ok(tokens.access_token);
    assert.ok(tokens.refresh_token);

    const refreshResponse = await fetch(`${origin}/token`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id: clientInfo.client_id, refresh_token: tokens.refresh_token, resource: endpoint }).toString(),
    });
    assert.equal(refreshResponse.status, 200);
    const refreshed = await refreshResponse.json();
    assert.ok(refreshed.access_token);
    assert.notEqual(refreshed.refresh_token, tokens.refresh_token);

    const closing = waitForClose(child);
    child.kill('SIGTERM');
    await Promise.race([closing, new Promise((resolve) => setTimeout(resolve, 3000))]);
    if (child.exitCode === null) child.kill('SIGKILL');
    child = launchServer();
    let restartedReady = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      if (child.exitCode !== null) throw new Error(`HTTP MCP failed to restart: ${stderr.slice(-1200)}`);
      try {
        if ((await fetch(`${origin}/.well-known/oauth-authorization-server`)).status === 200) { restartedReady = true; break; }
      } catch { /* listener not ready */ }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(restartedReady, `OAuth server did not restart: ${stderr.slice(-1200)}`);
    const reconnectUrl = new URL(`${origin}/authorize`);
    reconnectUrl.search = new URLSearchParams({
      client_id: clientInfo.client_id, response_type: 'code', redirect_uri: 'http://127.0.0.1:45678/callback',
      code_challenge: challenge, code_challenge_method: 'S256', resource: endpoint, state: 'reconnect-state', scope: 'mcp:tools',
    }).toString();
    const reconnect = await fetch(reconnectUrl, { redirect: 'manual' });
    assert.equal(reconnect.status, 302, 'previously trusted client should reconnect without another consent page');
    const reconnectCallback = new URL(reconnect.headers.get('location'));
    assert.equal(reconnectCallback.searchParams.get('state'), 'reconnect-state');
    assert.ok(reconnectCallback.searchParams.get('code'));
    const storePath = path.join(home, '.myriad-commander', 'oauth-store.json');
    assert.equal((await fs.stat(storePath)).mode & 0o777, 0o600, 'OAuth store should be owner-only');
    const persistedRefresh = await fetch(`${origin}/token`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id: clientInfo.client_id, refresh_token: refreshed.refresh_token, resource: endpoint }).toString(),
    });
    assert.equal(persistedRefresh.status, 200, 'registered client and refresh token should survive a server restart');
    const persistedTokens = await persistedRefresh.json();

    const transport = new StreamableHTTPClientTransport(new URL(endpoint), { requestInit: { headers: { Authorization: `Bearer ${persistedTokens.access_token}` } } });
    const client = new Client({ name: 'myriad-oauth-integration-test', version: '1.0.0' });
    clients.push(client);
    await client.connect(transport);
    const listed = await client.listTools();
    assert.ok(listed.tools.length >= 31);
    assert.ok(listed.tools.some((tool) => tool.name === 'inspect_project'));
    assert.ok(listed.tools.some((tool) => tool.name === 'serena_status'));
    await client.close();

    const noAuth = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(noAuth.status, 401);
    assert.match(noAuth.headers.get('www-authenticate') || '', /oauth-protected-resource\/mcp/);
  } finally {
    await Promise.all(clients.map((client) => client.close().catch(() => undefined)));
    if (child.exitCode === null) child.kill('SIGTERM');
    await Promise.race([waitForClose(child), new Promise((resolve) => setTimeout(resolve, 3000))]);
    if (child.exitCode === null) child.kill('SIGKILL');
    await fs.rm(dir, { recursive: true, force: true });
  }
});
