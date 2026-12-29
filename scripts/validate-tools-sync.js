#!/usr/bin/env node
/**
 * Validates that the tools listed in mcpb-bundle/manifest.json match
 * the tools actually provided by the running MCP server
 * 
 * This uses JSON-RPC to query the server directly, avoiding fragile regex parsing.
 */

import { readFile } from 'fs/promises';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { spawn } from 'child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const rootDir = join(__dirname, '..');

// ANSI color codes for pretty output
const colors = {
  reset: '\x1b[0m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  cyan: '\x1b[36m'
};

async function extractToolsFromManifest() {
  let content;
  try {
    content = await readFile(join(rootDir, 'mcpb-bundle', 'manifest.json'), 'utf-8');
  } catch {
    // Local source checkout: use the root manifest when no packaged bundle exists.
    content = await readFile(join(rootDir, 'manifest.json'), 'utf-8');
  }
  const manifest = JSON.parse(content);
  
  return manifest.tools.map(tool => tool.name).sort();
}

async function extractToolsFromServer() {
  return new Promise((resolve, reject) => {
    const serverPath = join(rootDir, 'dist', 'index.js');
    const server = spawn(process.execPath, [serverPath], {
      cwd: rootDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env }
    });

    const timeoutMs = Number.parseInt(process.env.MYRIAD_VALIDATE_TIMEOUT_MS || '15000', 10);
    const deadline = Number.isFinite(timeoutMs) && timeoutMs >= 1000
      ? timeoutMs
      : 15000;
    let stdoutBuffer = '';
    let stderrTail = '';
    let settled = false;
    let phase = 'initialize';

    const finish = (error, tools) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (!server.killed) server.kill('SIGTERM');
      if (error) reject(error);
      else resolve(tools);
    };

    const send = (message) => {
      if (server.stdin.destroyed || !server.stdin.writable) {
        finish(new Error('MCP server stdin closed before validation completed'));
        return;
      }
      server.stdin.write(JSON.stringify(message) + '\n', (error) => {
        if (error) finish(new Error(`Failed to write MCP request: ${error.message}`));
      });
    };

    const timeout = setTimeout(() => {
      const detail = stderrTail.trim();
      finish(new Error(`Timed out waiting for MCP ${phase} response after ${deadline}ms${detail ? `: ${detail}` : ''}`));
      if (server.exitCode === null) {
        server.kill('SIGKILL');
      }
    }, deadline);

    server.stdout.setEncoding('utf8');
    server.stdout.on('data', (chunk) => {
      stdoutBuffer += chunk;
      if (stdoutBuffer.length > 1024 * 1024) {
        finish(new Error('MCP server emitted more than 1 MiB without a complete response'));
        server.kill('SIGKILL');
        return;
      }

      let newline;
      while ((newline = stdoutBuffer.indexOf('\n')) !== -1) {
        const line = stdoutBuffer.slice(0, newline).trim();
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        if (!line) continue;

        let message;
        try {
          message = JSON.parse(line);
        } catch {
          // Ignore non-JSON diagnostic output; protocol responses are JSON-RPC lines.
          continue;
        }

        if (message.id === 1) {
          if (message.error) {
            finish(new Error(`MCP initialize failed: ${message.error.message || JSON.stringify(message.error)}`));
            return;
          }
          if (!message.result) continue;

          phase = 'tools/list';
          send({
            jsonrpc: '2.0',
            method: 'notifications/initialized'
          });
          send({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/list',
            params: {}
          });
        } else if (message.id === 2) {
          if (message.error) {
            finish(new Error(`MCP tools/list failed: ${message.error.message || JSON.stringify(message.error)}`));
            return;
          }
          if (!Array.isArray(message.result?.tools)) {
            finish(new Error('MCP tools/list response did not contain a tools array'));
            return;
          }
          // Serena's proxied tool set is discovered dynamically from the installed
          // Serena version. Validate MC's stable bridge controls here; Serena tools
          // are validated by the Serena bridge integration tests.
          const stableSerenaTools = new Set(['serena_status', 'serena_restart', 'serena_stop', 'serena_timer_heartbeat']);
          const tools = message.result.tools.map((tool) => tool.name)
            .filter((name) => Boolean(name) && (!name.startsWith('serena_') || stableSerenaTools.has(name)))
            .sort();
          finish(null, tools);
          return;
        }
      }
    });

    server.stderr.setEncoding('utf8');
    server.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-8192);
    });

    server.on('error', (error) => {
      finish(new Error(`Failed to start MCP server: ${error.message}`));
    });

    server.on('close', (code, signal) => {
      if (!settled) {
        const detail = stderrTail.trim();
        finish(new Error(`MCP server exited before validation completed (code=${code}, signal=${signal})${detail ? `: ${detail}` : ''}`));
      }
    });

    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: {
          name: 'validate-tools-sync',
          version: '1.0.0'
        }
      }
    });
  });
}

async function main() {
  console.log(`${colors.cyan}🔍 Validating tool synchronization...${colors.reset}\n`);
  
  try {
    const manifestTools = await extractToolsFromManifest();
    const serverTools = await extractToolsFromServer();
    
    console.log(`${colors.blue}📋 Manifest tools (${manifestTools.length}):${colors.reset}`);
    manifestTools.forEach(tool => console.log(`   - ${tool}`));
    
    console.log(`\n${colors.blue}⚙️  Server tools (${serverTools.length}):${colors.reset}`);
    serverTools.forEach(tool => console.log(`   - ${tool}`));
    
    // Find differences
    const missingInManifest = serverTools.filter(t => !manifestTools.includes(t));
    const missingInServer = manifestTools.filter(t => !serverTools.includes(t));
    
    console.log('\n' + '='.repeat(60));
    
    if (missingInManifest.length === 0 && missingInServer.length === 0) {
      console.log(`${colors.green}✅ SUCCESS: All tools are in sync!${colors.reset}`);
      console.log(`${colors.green}   Both manifest.json and server.ts have ${manifestTools.length} tools.${colors.reset}`);
      process.exit(0);
    } else {
      console.log(`${colors.red}❌ MISMATCH DETECTED!${colors.reset}\n`);
      
      if (missingInManifest.length > 0) {
        console.log(`${colors.yellow}⚠️  Tools in server.ts but NOT in manifest.json:${colors.reset}`);
        missingInManifest.forEach(tool => console.log(`   ${colors.red}✗${colors.reset} ${tool}`));
        console.log();
      }
      
      if (missingInServer.length > 0) {
        console.log(`${colors.yellow}⚠️  Tools in manifest.json but NOT in server.ts:${colors.reset}`);
        missingInServer.forEach(tool => console.log(`   ${colors.red}✗${colors.reset} ${tool}`));
        console.log();
      }
      
      console.log(`${colors.red}Please update the files to match!${colors.reset}`);
      process.exit(1);
    }
    
  } catch (error) {
    console.error(`${colors.red}❌ Error:${colors.reset}`, error.message);
    process.exit(1);
  }
}

main();
