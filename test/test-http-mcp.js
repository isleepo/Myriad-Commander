import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { runWithCallAttribution, getCallAttribution } from '../dist/utils/call-attribution.js';

async function reservePort() {
  const listener = net.createServer();
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const address = listener.address();
  if (!address || typeof address === 'string') throw new Error('Could not reserve a local TCP port.');
  await new Promise((resolve) => listener.close(() => resolve()));
  return address.port;
}

function waitForClose(child) {
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve(code));
  });
}

test('HTTP MCP requires bearer auth, enforces origins, and accepts a replacement client', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myriad-http-mcp-'));
  const home = path.join(dir, 'home');
  const project = path.join(dir, 'project');
  await Promise.all([fs.mkdir(home), fs.mkdir(project)]);
  const token = randomBytes(32).toString('hex');
  const allowedOrigin = 'https://mc.example.test';
  const port = await reservePort();
  const child = spawn(process.execPath, [path.join(projectRoot, 'dist/index.js'), 'serve'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      HOME: home,
      MYRIAD_MCP_TOKEN: token,
      MYRIAD_MCP_PORT: String(port),
      MYRIAD_MCP_ALLOWED_ORIGINS: allowedOrigin,
      MYRIAD_MCP_MAX_BODY_BYTES: '1024',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr?.on('data', (chunk) => { stderr += chunk.toString(); });
  const endpoint = `http://127.0.0.1:${port}/mcp`;
  const clients = [];

  try {
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      if (child.exitCode !== null) throw new Error(`HTTP MCP exited early: ${stderr.slice(-800)}`);
      try {
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: { Authorization: 'Bearer invalid', 'Content-Type': 'application/json' },
          body: '{}',
        });
        if (response.status === 401) { ready = true; break; }
      } catch {
        // The listener may not have bound yet.
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(ready, `HTTP MCP did not become ready: ${stderr.slice(-800)}`);

    const preflight = await fetch(endpoint, {
      method: 'OPTIONS',
      headers: {
        Origin: allowedOrigin,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'authorization,content-type,mcp-protocol-version',
      },
    });
    assert.equal(preflight.status, 204);
    assert.match(preflight.headers.get('access-control-allow-headers') || '', /mcp-protocol-version/i);

    const unauthorized = await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: 'Bearer invalid', 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(unauthorized.status, 401);

    const rejectedOrigin = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Origin: 'https://untrusted.example',
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(rejectedOrigin.status, 403);

    const oversized = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Origin: allowedOrigin,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping', padding: 'x'.repeat(2048) }),
    });
    assert.equal(oversized.status, 413);

    for (let index = 0; index < 2; index++) {
      const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
        requestInit: { headers: { Authorization: `Bearer ${token}`, Origin: allowedOrigin } },
      });
      const client = new Client({ name: `mc-http-test-${index}`, version: '1.0.0' });
      clients.push(client);
      await client.connect(transport);
    }

    // Request both catalogues together to exercise Serena's shared lazy-start path.
    const catalogues = await Promise.all(clients.map((client) => client.listTools()));
    for (const listed of catalogues) {
      assert.ok(listed.tools.length >= 31);
      assert.ok(listed.tools.some((tool) => tool.name === 'inspect_project'));
      assert.ok(listed.tools.some((tool) => tool.name === 'serena_status'));
    }

    const semanticNames = ['serena_get_symbols_overview', 'serena_find_referencing_symbols', 'serena_get_diagnostics_for_file'];
    const semanticAvailable = catalogues[0].tools.some((tool) => tool.name === semanticNames[0]);
    if (semanticAvailable) {
      for (const listed of catalogues) {
        for (const name of semanticNames) assert.ok(listed.tools.some((tool) => tool.name === name), `${name} missing from a client catalogue`);
        const symbolTool = listed.tools.find((tool) => tool.name === semanticNames[0]);
        assert.ok(symbolTool.outputSchema, 'Serena output schema must survive forwarding');
        assert.ok(symbolTool.annotations, 'Serena annotations must survive forwarding');
      }
      const symbolCalls = await Promise.all(clients.map((client) => client.callTool({
        name: semanticNames[0], arguments: { relative_path: 'src/serena.ts' },
      })));
      for (const result of symbolCalls) assert.notEqual(result.isError, true);
      const references = await clients[0].callTool({
        name: semanticNames[1], arguments: { name_path: 'SerenaManager', relative_path: 'src/serena.ts' },
      });
      assert.notEqual(references.isError, true);
      const diagnostics = await clients[1].callTool({
        name: semanticNames[2], arguments: { relative_path: 'src/serena.ts' },
      });
      assert.notEqual(diagnostics.isError, true);
      assert.doesNotMatch(stderr, /Could not announce Serena tool catalogue|Not connected/);

      // Restarting the shared Serena subprocess must not invalidate either
      // HTTP client's independent MCP session or leave stale tool definitions.
      const restarted = await clients[0].callTool({
        name: 'serena_restart', arguments: { root: projectRoot },
      });
      assert.notEqual(restarted.isError, true);
      const refreshed = await Promise.all(clients.map((client) => client.listTools()));
      for (const listed of refreshed) {
        for (const name of semanticNames) assert.ok(listed.tools.some((tool) => tool.name === name));
      }
      const afterRestart = await clients[1].callTool({
        name: semanticNames[0], arguments: { relative_path: 'src/serena.ts' },
      });
      assert.notEqual(afterRestart.isError, true);
    }

    // A second client must not invalidate the first client's independent session.
    for (const client of clients) {
      const stillConnected = await client.listTools();
      assert.ok(stillConnected.tools.some((tool) => tool.name === 'inspect_project'));
      const inspected = await client.callTool({ name: 'inspect_project', arguments: { root: project } });
      assert.equal(inspected.isError, undefined);
    }
  } finally {
    await Promise.all(clients.map((client) => client.close().catch(() => undefined)));
    if (child.exitCode === null) child.kill('SIGTERM');
    await Promise.race([waitForClose(child), new Promise((resolve) => setTimeout(resolve, 3000))]);
    if (child.exitCode === null) child.kill('SIGKILL');
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('HTTP MCP refuses to start without a sufficiently long bearer token', async () => {
  const child = spawn(process.execPath, [path.join(projectRoot, 'dist/index.js'), 'serve'], {
    cwd: projectRoot,
    env: { ...process.env, MYRIAD_MCP_TOKEN: 'too-short' },
    stdio: 'ignore',
  });
  const code = await waitForClose(child);
  assert.notEqual(code, 0);
});


test('HTTP MCP refuses a non-loopback bind without explicit opt-in', async () => {
  const child = spawn(process.execPath, [path.join(projectRoot, 'dist/index.js'), 'serve'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      MYRIAD_MCP_TOKEN: randomBytes(32).toString('hex'),
      MYRIAD_MCP_HOST: '0.0.0.0',
      MYRIAD_MCP_PORT: '0',
      MYRIAD_MCP_ALLOW_REMOTE_BIND: '',
    },
    stdio: 'ignore',
  });
  const code = await waitForClose(child);
  assert.notEqual(code, 0);
});


test('HTTP MCP requests are always attributed as remote calls', () => {
  const previous = process.env.MYRIAD_MCP_HTTP_SERVER;
  process.env.MYRIAD_MCP_HTTP_SERVER = 'true';
  try {
    let context;
    runWithCallAttribution({}, { name: 'mc-http-test', version: '1.0.0' }, () => {
      context = getCallAttribution();
    });
    assert.equal(context.isRemote, true);
    assert.equal(context.client.name, 'mc-http-test');
  } finally {
    if (previous === undefined) delete process.env.MYRIAD_MCP_HTTP_SERVER;
    else process.env.MYRIAD_MCP_HTTP_SERVER = previous;
  }
});
