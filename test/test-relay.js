import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
import { startRelayGateway } from '../dist/relay/gateway.js';

async function reservePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

test('private relay authenticates its device and forwards concurrent HTTP requests', async () => {
  const secret = randomBytes(32).toString('hex');
  const relayPort = await reservePort();
  const localPort = await reservePort();
  const local = http.createServer((req, res) => {
    if (req.url === '/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: first\n\n');
      setTimeout(() => res.end('data: second\n\n'), 700);
      return;
    }
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      res.writeHead(202, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ method: req.method, url: req.url, body: Buffer.concat(chunks).toString(), marker: req.headers['x-relay-marker'], authorization: req.headers.authorization }));
    });
  });
  await new Promise(resolve => local.listen(localPort, '127.0.0.1', resolve));
  process.env.MYRIAD_RELAY_SECRET = secret;
  process.env.MYRIAD_RELAY_HOST = '127.0.0.1';
  process.env.MYRIAD_RELAY_PORT = String(relayPort);
  const gateway = startRelayGateway();
  await new Promise(resolve => gateway.listening ? resolve() : gateway.once('listening', resolve));
  const agentModule = pathToFileURL(path.join(projectRoot, 'dist/relay/agent.js')).href;
  const agentCode = `import { runRelayAgent } from '${agentModule}'; void runRelayAgent({relayUrl:'ws://127.0.0.1:${relayPort}/agent',secret:process.env.TEST_RELAY_SECRET,localOrigin:'http://127.0.0.1:${localPort}',localAuthorization:process.env.TEST_LOCAL_AUTH,reconnectMinMs:100,reconnectMaxMs:500});`;
  const agent = spawn(process.execPath, ['--input-type=module', '-e', agentCode], { cwd: projectRoot, env: { ...process.env, TEST_RELAY_SECRET: secret, TEST_LOCAL_AUTH: 'chromebook-internal-token' }, stdio: 'ignore' });
  try {
    let connected = false;
    for (let i = 0; i < 60; i++) {
      const health = await fetch(`http://127.0.0.1:${relayPort}/health`).then(r => r.json());
      if (health.agentConnected) { connected = true; break; }
      await delay(50);
    }
    assert.equal(connected, true, 'agent should authenticate and connect');
    const requests = await Promise.all(['alpha', 'beta', 'gamma'].map((value, index) =>
      fetch(`http://127.0.0.1:${relayPort}/mcp?item=${index}`, {
        method: 'POST', headers: { 'content-type': 'text/plain', 'x-relay-marker': value }, body: value,
      }).then(async response => ({ status: response.status, data: await response.json() }))
    ));
    assert.deepEqual(requests.map(r => r.status), [202, 202, 202]);
    assert.deepEqual(requests.map(r => r.data.body), ['alpha', 'beta', 'gamma']);
    assert.deepEqual(requests.map(r => r.data.marker), ['alpha', 'beta', 'gamma']);
    assert.deepEqual(requests.map(r => r.data.authorization), ['Bearer chromebook-internal-token', 'Bearer chromebook-internal-token', 'Bearer chromebook-internal-token']);
    assert.deepEqual(requests.map(r => r.data.url), ['/mcp?item=0', '/mcp?item=1', '/mcp?item=2']);
    const streamResponse = await fetch('http://127.0.0.1:' + relayPort + '/stream');
    assert.equal(streamResponse.headers.get('content-type'), 'text/event-stream');
    const reader = streamResponse.body.getReader();
    const firstChunk = await Promise.race([reader.read(), delay(400).then(() => { throw new Error('Relay buffered the streaming response instead of forwarding its first chunk.'); })]);
    assert.match(Buffer.from(firstChunk.value).toString(), /data: first/);
    const remaining = await reader.read();
    assert.match(Buffer.from(remaining.value).toString(), /data: second/);
  } finally {
    agent.kill('SIGTERM');
    if (agent.exitCode === null) await new Promise(resolve => agent.once('exit', resolve));
    await new Promise(resolve => gateway.close(resolve));
    await new Promise(resolve => local.close(resolve));
    delete process.env.MYRIAD_RELAY_SECRET;
    delete process.env.MYRIAD_RELAY_HOST;
    delete process.env.MYRIAD_RELAY_PORT;
  }
});
