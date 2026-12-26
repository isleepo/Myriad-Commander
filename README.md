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

Then start Myriad Commander remote access with:

```bash
mcmd
```

`mcmd` starts the loopback MCP server and a Cloudflare Quick Tunnel directly to it, waits for the public OAuth discovery endpoint to return HTTP 200, then prints and copies the MCP endpoint. No external server or relay configuration is needed. Quick Tunnel hostnames are temporary and can take several minutes to appear in DNS; the launcher checks reachability instead of claiming success merely because cloudflared started. OAuth client registrations and hashed access/refresh token records persist in `~/.myriad-commander/oauth-store.json` with owner-only permissions; raw OAuth tokens are not written to that file.

In ChatGPT, create the custom MCP connection with **OAuth** authentication (not a static bearer/API-key setting). On the first connection, review the requested access and tap **Approve connection**. MC remembers that client for future reconnects; no local key is needed.

Other commands:

```bash
mcmd status
mcmd restart    # Reload MC while preserving the active tunnel URL
mcmd token       # Legacy bearer token for local/older clients
mcmd stop
mcmd stdio       # Start the regular local stdio MCP server
mcmd ui          # Open the interactive Termux UI in the current folder
mcmd ui ~/MyProject  # Open it against a specific project
```

### Terminal UI

The optional `mcmd ui` command opens MC's OpenCode-style interactive Termux workspace. It runs OpenCode's `run --format json` interface with persistent session IDs, so you can hold multi-turn coding conversations without leaving the UI. It streams assistant text, reasoning blocks (`--thinking`), tool activity, step status, and errors into separate views. Sessions and transcripts are stored locally in `~/.myriad-commander/opencode-ui-sessions.json` and are scoped to the selected project directory. The UI does not restart or replace MC's background MCP server, relay, supervisor, or wake lock.

Controls: `n` creates an empty conversation, `a` toggles its permission auto-approval, `m` sends the first message or a follow-up, `t` toggles the reasoning view, `o` shows conversation output, `l` shows tool activity, arrow keys or `j/k` select conversations, Page Up/Down (or `[`/`]`) scroll, `x` cancels the current response, and `q` exits. Auto-approval is OFF by default, so you can choose the permission mode before sending the first prompt. When enabled, OpenCode may execute tools and modify project files without prompting; enable it only when you intend to grant that authority. Without it, non-interactive OpenCode runs may deny tools requiring permission. Reasoning is displayed only when OpenCode emits reasoning blocks; the UI does not invent hidden thoughts. The current interactive coding mode uses OpenCode's `build` agent; other agent CLIs remain available through MC's read-only review tools, not this multi-turn UI.

Cloudflare Quick Tunnels are account-less and free, but their hostname changes after a restart and they have no uptime guarantee. Cloudflare currently documents them as development tunnels; the launcher verifies the endpoint but cannot guarantee provider availability. Keep Termux and the phone online while ChatGPT is connected. Do not share the local approval key or legacy bearer token. Set `MYRIAD_TUNNEL_READY_TIMEOUT` (seconds; default 420) before running `mcmd` to change how long startup waits for public DNS and HTTPS to become available.

### Termux command name

The primary Termux launcher command is `mcmd` (Myriad Commander). Start direct remote access with `mcmd`; use `mcmd status`, `mcmd logs`, `mcmd restart`, `mcmd token`, `mcmd stop`, or `mcmd stdio` for the related operations. The older `myriad` command remains as a backwards-compatible alias. Install or refresh both commands with `npm run termux:install-launcher`.
