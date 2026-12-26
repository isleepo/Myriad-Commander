import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

type SerenaTool = {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  [metadata: string]: unknown;
};

const TOOL_PREFIX = 'serena_';
const START_TIMEOUT_MS = 90_000;

class SerenaManager {
  private client?: Client;
  private transport?: StdioClientTransport;
  private tools: SerenaTool[] = [];
  private starting?: Promise<SerenaTool[]>;
  private lastError?: string;
  private startedAt?: string;
  private projectRoot?: string;

  private resolveProjectRoot(root?: string): string {
    const configured = root || process.env.MYRIAD_SERENA_PROJECT || process.cwd();
    return path.resolve(configured);
  }

  async start(root?: string): Promise<SerenaTool[]> {
    const projectRoot = this.resolveProjectRoot(root);
    // A client/transport is assigned before the MCP handshake and tools/list
    // complete. Always join the in-flight startup first; otherwise a concurrent
    // tools/list or tool call can observe an empty, half-started catalogue.
    if (this.starting) return this.starting;
    if (this.client && this.projectRoot === projectRoot && this.tools.length > 0) return this.tools;

    this.starting = this.startInternal(projectRoot);
    try {
      return await this.starting;
    } finally {
      this.starting = undefined;
    }
  }

  private async startInternal(projectRoot: string): Promise<SerenaTool[]> {
    await this.stop();
    this.lastError = undefined;
    this.projectRoot = projectRoot;

    const launcher = process.env.MYRIAD_SERENA_LAUNCHER || 'proot-distro';
    const executable = process.env.MYRIAD_SERENA_EXECUTABLE || '/root/.local/bin/serena';
    // Fail fast when the optional Debian/Serena runtime is absent. This keeps
    // ordinary MC startup responsive on devices that have not installed it.
    if (launcher === 'proot-distro') {
      const probe = spawnSync(launcher, ['login', 'debian', '--', 'test', '-x', executable], {
        cwd: projectRoot,
        stdio: 'ignore',
        timeout: 5_000,
      });
      if (probe.error || probe.status !== 0) {
        this.lastError = probe.error?.message || 'Serena was not found in the Debian proot environment';
        throw new Error(this.lastError);
      }
    }

    const transport = new StdioClientTransport({
      command: launcher,
      args: [
        'login', 'debian', '--',
        executable,
        'start-mcp-server',
        '--context', process.env.MYRIAD_SERENA_CONTEXT || 'agent',
        '--agent-interface', process.env.MYRIAD_SERENA_INTERFACE || 'tools',
        '--project', projectRoot,
        '--headless',
        '--open-web-dashboard', 'false',
        '--log-level', process.env.MYRIAD_SERENA_LOG_LEVEL || 'WARNING',
      ],
      cwd: projectRoot,
      stderr: 'pipe',
      env: Object.fromEntries(Object.entries(process.env).filter(([, value]) => value !== undefined)) as Record<string, string>,
    });
    const client = new Client(
      { name: 'myriad-commander-serena-bridge', version: '0.1.0' },
      { capabilities: {} },
    );

    this.transport = transport;
    this.client = client;
    transport.onerror = (error) => {
      if (this.transport === transport) this.lastError = error instanceof Error ? error.message : String(error);
    };
    transport.onclose = () => {
      if (this.transport === transport) {
        this.client = undefined;
        this.transport = undefined;
        this.tools = [];
        this.lastError = this.lastError || 'Serena subprocess closed unexpectedly';
      }
    };

    try {
      let startupTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          client.connect(transport),
          new Promise<never>((_, reject) => {
            startupTimer = setTimeout(() => reject(new Error(`Serena startup timed out after ${START_TIMEOUT_MS}ms`)), START_TIMEOUT_MS);
          }),
        ]);
      } finally {
        if (startupTimer) clearTimeout(startupTimer);
      }
      const listed = await client.listTools();
      this.tools = listed.tools
        .filter((tool) => typeof tool.name === 'string' && !tool.name.startsWith(TOOL_PREFIX))
        .map((tool) => ({
          ...tool,
          name: tool.name,
          description: tool.description || 'Serena project-intelligence tool.',
          inputSchema: tool.inputSchema as Record<string, unknown>,
        }));
      this.startedAt = new Date().toISOString();
      return this.tools;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      await this.stop();
      throw new Error(`Unable to start Serena in the Debian proot environment: ${this.lastError}`);
    }
  }

  async listTools(): Promise<SerenaTool[]> {
    // Every HTTP session shares this manager. A second session may request its
    // catalogue while the first session is still starting Serena; join that
    // same startup instead of exposing the temporary empty tools array.
    if (this.starting) return this.starting;
    if (!this.client || this.tools.length === 0) return this.start();
    return this.tools;
  }

  async callTool(prefixedName: string, args: Record<string, unknown> = {}) {
    if (!prefixedName.startsWith(TOOL_PREFIX)) {
      throw new Error('Invalid Serena tool name.');
    }
    const name = prefixedName.slice(TOOL_PREFIX.length);
    if (!this.tools.some((tool) => tool.name === name)) {
      await this.start();
    }
    if (!this.client || !this.tools.some((tool) => tool.name === name)) {
      throw new Error(`Serena tool is not available: ${name}`);
    }
    return this.client.callTool({ name, arguments: args });
  }

  status() {
    return {
      running: !!this.client,
      projectRoot: this.projectRoot,
      startedAt: this.startedAt,
      toolCount: this.tools.length,
      tools: this.tools.map((tool) => tool.name),
      runtime: 'Debian proot (Termux)',
      lastError: this.lastError,
    };
  }

  async restart(root?: string): Promise<SerenaTool[]> {
    await this.stop();
    return this.start(root);
  }

  async stop(): Promise<void> {
    const client = this.client;
    const transport = this.transport;
    this.client = undefined;
    this.transport = undefined;
    this.tools = [];
    this.startedAt = undefined;
    if (client) {
      try { await client.close(); } catch { /* process may already have exited */ }
    }
    if (transport) {
      try { await transport.close(); } catch { /* process may already have exited */ }
    }
  }
}

export const serenaManager = new SerenaManager();
export const SERENA_TOOL_PREFIX = TOOL_PREFIX;
