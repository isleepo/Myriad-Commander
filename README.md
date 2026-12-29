# Myriad Commander

**A local-first development companion for AI coding agents.**

Myriad Commander (MC) is an MCP server for filesystem operations, terminal sessions, process control, codebase inspection, and repeatable development workflows. It is designed to run on the user's own device, including Android through Termux.

> **Project status:** Early development. This project is derived from Desktop Commander MCP. The original MIT license and upstream copyright notices are retained in LICENSE. See upstream/README.md for the original project's documentation.

## What MC provides

### Inherited core tools
- Read, write, move, inspect, and search files.
- Persistent terminal and REPL sessions.
- Start, inspect, interact with, and terminate processes.
- Structured edits and range-based document operations.
- PDF, DOCX, spreadsheet, and image file support where the platform dependencies are available.
- Local tool history and configurable command safety controls.

### Myriad additions
- A separate ~/.myriad-commander/ configuration directory.
- Myriad-specific MCP identity and CLI command.
- inspect_project for repository structure, manifests, dependencies, scripts, and Git status.
- research_memory, research_source_batch, and research_validate expose the curated project-memory retrieval, bounded source evidence batching, and integrity validation helpers directly as MCP tools. The default memory root is ~/project_memory and is subject to MC's allowedDirectories policy; set MYRIAD_PYTHON if Python is not named python.
- list_agent_runtimes for local Claude Code, Codex, Gemini CLI, and OpenCode discovery.
- run_agent_review plus task polling/cancellation tools for parallel, read-only AI reviews.
- Native Serena MCP bridge: MC manages Serena as a child MCP server in Debian proot on Termux and exposes Serena's semantic tools with the `serena_` prefix. Includes status/restart/stop controls and automatic subprocess cleanup.
- Telemetry disabled by default; no Desktop Commander telemetry endpoint is contacted.
- Remote feature-flag fetching disabled by default.
- The upstream hosted relay and installers are archived. MC provides an authenticated, self-hosted Streamable HTTP MCP endpoint for use behind a local reverse proxy or tunnel; it does not depend on the Desktop Commander cloud relay.
- Termux-aware esbuild selection and a smaller default libuv thread pool on Termux.

## Requirements

- Node.js 22.12 or newer.
- npm.
- Git is recommended.
- On Termux, install Node.js and build tools using the Termux package manager. Install Chromium with pkg install chromium only if you need Markdown-to-PDF rendering; MC will not download an incompatible Linux browser on Android.

## Build on Termux

~~~sh
pkg update
pkg install nodejs-lts git ripgrep
cd ~/Myriad_Commander
npm ci --ignore-scripts --no-audit --no-fund
npm run build
~~~

Start the MCP server:

~~~sh
node ~/Myriad_Commander/dist/index.js
~~~

The process communicates over standard input/output using MCP stdio. Configure your MCP-compatible client to launch the command above.

## Version management

MC uses SemVer-style versions. Bump the release level once for a release, not once per commit:

~~~sh
npm run version:patch   # compatible fixes: 0.1.0 -> 0.1.1
npm run version:minor   # compatible features: 0.1.0 -> 0.2.0
npm run version:major   # breaking public changes: 0.1.0 -> 1.0.0
npm run version:alpha   # next alpha candidate
npm run version:sync    # synchronize version metadata without bumping
~~~

Preview without writing with `npm run version:patch -- --dry-run`. The updater synchronizes `package.json`, `package-lock.json`, `src/version.ts`, and the root stable `manifest.json`. Prereleases deliberately leave the root stable manifest unchanged. It does not create Git commits or tags; release publication remains a separate, deliberate step.

## Serena integration on Termux

Serena is installed inside the Debian proot environment because one of its Python dependencies (`psutil`) does not build on Android's native Python. MC launches Serena over stdio, discovers its current tool set, prefixes the tools with `serena_`, forwards tool calls, and stops the child process with MC. The default project is the MC process working directory; override it with `MYRIAD_SERENA_PROJECT`.

Install the runtime once:

```bash
pkg install proot-distro
proot-distro install debian
proot-distro login debian -- bash -lc 'apt-get update && apt-get install -y curl ca-certificates git python3 python3-venv build-essential pkg-config && curl -LsSf https://astral.sh/uv/install.sh | sh && /root/.local/bin/uv tool install --from git+https://github.com/oraios/serena serena-agent'
```

MC exposes `serena_status`, `serena_restart`, and `serena_stop`, plus Serena's dynamically discovered tools (for example `serena_find_symbol`, `serena_get_symbols_overview`, and `serena_get_diagnostics_for_file`). The bridge defaults to Serena's `agent` context and classic `tools` interface for broad MCP compatibility. Optional overrides: `MYRIAD_SERENA_CONTEXT`, `MYRIAD_SERENA_INTERFACE`, `MYRIAD_SERENA_EXECUTABLE`, `MYRIAD_SERENA_LAUNCHER`, and `MYRIAD_SERENA_LOG_LEVEL`.

## Remote MCP over HTTP

For remote access, MC provides an OAuth 2.1-protected Streamable HTTP endpoint bound to loopback (`127.0.0.1`) by default. The Termux launcher uses a **direct outbound tunnel**: Cloudflare Tunnel forwards HTTPS requests straight to MC's local MCP server. There is no separate relay gateway, relay agent, VPS, or publicly bound phone port. ChatGPT uses authorization-code OAuth with PKCE (S256), dynamic client registration, short-lived access tokens, and rotating refresh tokens. The owner approves the ChatGPT client once in a browser. MC remembers the approved client in its owner-only OAuth store and silently authorizes its future reconnects.

~~~sh
export MYRIAD_MCP_TOKEN="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')"
"$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')"
export MYRIAD_MCP_PUBLIC_URL="https://your-public-host.example"
export MYRIAD_MCP_MAX_BODY_BYTES=26214400  # Optional; default is 25 MiB
node ~/Myriad_Commander/dist/index.js serve
~~~

The MCP endpoint is `https://your-public-host.example/mcp`. OAuth discovery is published at `/.well-known/oauth-authorization-server` and `/.well-known/oauth-protected-resource/mcp`. The legacy bearer token remains supported for local and existing clients. Requests with an `Origin` header are accepted only when the exact origin is listed in `MYRIAD_MCP_ALLOWED_ORIGINS` (comma-separated). The maximum JSON request body defaults to 25 MiB; `MYRIAD_MCP_MAX_BODY_BYTES` can be set from 1 KiB to 100 MiB.

Optional settings:
- `MYRIAD_MCP_HOST` and `MYRIAD_MCP_PORT` (defaults: `127.0.0.1` and `8765`).
- `MYRIAD_MCP_PUBLIC_URL` must be the public HTTPS origin used by the relay or reverse proxy; it is the OAuth issuer and token audience.

- `MYRIAD_MCP_ALLOWED_ORIGINS` for browser-based clients.
- `MYRIAD_MCP_MAX_BODY_BYTES` to adjust the request-size limit.
- `MYRIAD_MCP_ALLOW_REMOTE_BIND=1` is required before binding to a non-loopback interface. Keep the listener on loopback when using a tunnel.

Do not expose the legacy bearer token. The Termux launcher stores it with owner-only permissions.

## Project credit

Myriad Commander is maintained under the project credit **isleep**. It is derived from Desktop Commander MCP; see `LICENSE` and `upstream/README.md` for retained upstream licensing and attribution.

## Termux remote MCP startup

On Termux, install the one-command remote launcher from the project root:

```bash
npm run termux:install-launcher
```

Bare `mcmd` opens the MC main menu. Choose Nexus — GPT Chats, External Agents, or Tools; closing a section returns to the main menu. `mcmd nexus` opens the chat selector directly. Run `mcmd start` to start the background MCP server and relay without opening the interface; if `mcmd relay-stop` has disabled relay ownership on this device, the local server starts without reconnecting the relay.

In ChatGPT, create the custom MCP connection with **OAuth** authentication (not a static bearer/API-key setting). On the first connection, review the requested access and tap **Approve connection**. MC remembers that client for future reconnects; no local key is needed.

Other commands:

```bash
mcmd status
mcmd logs
mcmd restart
mcmd token
mcmd stop
mcmd relay-stop  # Disable this device's relay; local MCP stays running
mcmd relay-start # Re-enable this device as a relay candidate
mcmd stdio
mcmd menu        # Same as bare mcmd
mcmd start       # Quick-start MC without the menu
```

### Nexus interface

See [Nexus UI guide](docs/NEXUS_UI.md) for controls, the staged startup screen, navigation, integrated sections, and refresh behavior.

The MC main menu is the default interface. It provides **Start MC**, **Nexus — GPT Chats**, **External Agents**, and **Tools**. Select a section with the arrow keys and Enter; closing a section returns to the main menu. `mcmd nexus` opens the chats screen directly, while `mcmd start` starts the background service without opening an interface. Nexus lists independent ChatGPT sessions. Switching chats does not interrupt their work, and the user can send a direct message to one selected session while it continues working. In a chat panel, p requests pause, u requests resume, s requests graceful stop, and x requests a confirmed urgent stop; each request targets only the selected session. Sending the exact message `mcmd stop work` to a chat also latches its graceful stop: the agent finishes its current bounded task, checks `nexus_heartbeat`, then stops without starting another task.

Each independent ChatGPT conversation registers through `nexus_register_session`, calls `nexus_heartbeat` before changing session state, and sets its state to working only when `nextAction` is `continue`. It then runs a cooperative work loop: complete one bounded task, update activity, heartbeat again, and repeat while `nextAction` is `continue`. `nextAction` is `pause` when work must wait for resume and `stop` when any session-scoped stop request is latched (the exact `mcmd stop work` message or the Nexus UI stop controls); on stop, checkpoint and do not start another task. Session state and direct messages persist in `~/.myriad-commander/nexus-state.json` with owner-only file permissions. MC stores and routes messages; the GPT agent drives its own heartbeat loop. This is not a Serena timer or background worker, and MC cannot wake or re-invoke a dormant GPT conversation. The exact graceful-stop command is latched when sent. See `docs/NEXUS_HEARTBEAT.md` for the work-loop protocol.

The **External Agents** area exposes optional Claude Code, Codex, Gemini CLI and OpenCode integrations. Detected Claude, Codex and Gemini CLIs can be launched in their own interactive terminal sessions; OpenCode retains its existing interactive workspace inside this area. CLI detection checks executable/version only; it does not prove authentication or quota availability. GPT multi-chat remains the primary multi-agent conversation system.

### Termux command name

The primary Termux launcher command is `mcmd` (Myriad Commander). Bare `mcmd` opens the MC main menu; `mcmd nexus` opens the chat selector directly; `mcmd start` starts MC without opening the UI. Use `mcmd status`, `mcmd logs`, `mcmd restart`, `mcmd token`, `mcmd stop`, or `mcmd stdio` for direct operations. The older `myriad` command remains as a backwards-compatible alias. Install or refresh both commands with `npm run termux:install-launcher`.

## Serena work timer

Use the `serena_timer_heartbeat` tool to run a persistent timed work session (60 minutes by default). Start it once, then call a heartbeat after each bounded task and continue only while `shouldContinue` is true. See [Serena timer heartbeat](docs/SERENA_TIMER_HEARTBEAT.md) for the full cycle and actions. The timer is independent of Nexus and does not poll autonomously.
