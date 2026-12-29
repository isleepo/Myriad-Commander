#!/usr/bin/env node

// MUST be first: raises the libuv threadpool size before any fs work is
// submitted. See src/bootstrap.ts for why import order matters.
import './bootstrap.js';
import { FilteredStdioServerTransport } from './custom-stdio.js';
import { server, flushDeferredMessages } from './server.js';
import { commandManager } from './command-manager.js';
import { configManager } from './config-manager.js';
import { featureFlagManager } from './utils/feature-flags.js';
import { capture } from './utils/capture.js';
import { logToStderr, logger } from './utils/logger.js';
import { exitProcess } from './utils/exit-process.js';
import { preloadFileSupport } from './utils/files/index.js';
import { startHttpMcpServer } from './http-server.js';
import { serenaManager } from './serena.js';
import { autoTester } from './autotester.js';

// Store messages to defer until after initialization
const deferredMessages: Array<{ level: string, message: string }> = [];
function deferLog(level: string, message: string) {
  deferredMessages.push({ level, message });
}

async function runServer() {
  try {
    // Legacy installer and hosted-remote modes are intentionally not exposed by MC.
    // Use `serve` for MC's authenticated, self-hosted HTTP MCP endpoint.
    if (['setup', 'remove', 'remote'].includes(process.argv[2] || '')) {
      logToStderr('error', `The ${process.argv[2]} command is not available in Myriad Commander. Configure MCP using README.md.`);
      exitProcess(1);
      return;
    }

    // HTTP mode has no interactive onboarding surface.
    const httpMode = process.argv[2] === 'serve';
    const DISABLE_ONBOARDING = httpMode || process.argv.includes('--no-onboarding');
    if (DISABLE_ONBOARDING) {
      logToStderr('info', 'Onboarding disabled via --no-onboarding flag');
    }

    // Set global flag for onboarding control
    (global as any).disableOnboarding = DISABLE_ONBOARDING;

    // Create stdio transport FIRST so all stdio logging gets properly buffered.
    // HTTP mode uses the authenticated Streamable HTTP transport after config loads.
    const transport = httpMode ? undefined : new FilteredStdioServerTransport();

    // Export stdio transport for client-specific logging behavior.
    if (transport) global.mcpTransport = transport;

    try {
      deferLog('info', 'Loading configuration...');
      await configManager.loadConfig();
      deferLog('info', 'Configuration loaded successfully');

      // Initialize feature flags (non-blocking)
      deferLog('info', 'Initializing feature flags...');
      await featureFlagManager.initialize();
    } catch (configError) {
      deferLog('error', `Failed to load configuration: ${configError instanceof Error ? configError.message : String(configError)}`);
      if (configError instanceof Error && configError.stack) {
        deferLog('debug', `Stack trace: ${configError.stack}`);
      }
      deferLog('warning', 'Continuing with in-memory configuration only');
      // Continue anyway - we'll use an in-memory config
    }

    // Keep the optional Serena subprocess tied to MC's lifecycle.
    process.once('SIGINT', () => { void autoTester.stop().finally(() => serenaManager.stop()).finally(() => exitProcess(130)); });
    process.once('SIGTERM', () => { void autoTester.stop().finally(() => serenaManager.stop()).finally(() => exitProcess(143)); });

    // Handle uncaught exceptions
    process.on('uncaughtException', async (error) => {
      const errorMessage = error instanceof Error ? error.message : String(error);

      // If this is a JSON parsing error, log it to stderr but don't crash
      if (errorMessage.includes('JSON') && errorMessage.includes('Unexpected token')) {
        logger.error(`JSON parsing error: ${errorMessage}`);
        return; // Don't exit on JSON parsing errors
      }

      capture('run_server_uncaught_exception', {
        error: errorMessage
      });

      logger.error(`Uncaught exception: ${errorMessage}`);
      exitProcess(1);
    });

    // Handle unhandled rejections: log and keep serving. The code that created
    // the promise has already moved on (often a library's detached cleanup, as
    // with puppeteer's profile removal), so the server's state is intact, and
    // exiting would drop every running process, session and search.
    process.on('unhandledRejection', async (reason) => {
      const errorMessage = reason instanceof Error ? reason.message : String(reason);

      // A JSON parsing error is logged as before, and not sent to telemetry
      if (errorMessage.includes('JSON') && errorMessage.includes('Unexpected token')) {
        logger.error(`JSON parsing rejection: ${errorMessage}`);
        return;
      }

      capture('run_server_unhandled_rejection', {
        error: errorMessage
      });

      logger.error(`Unhandled rejection: ${errorMessage}`);
    });

    capture('run_server_start');

    deferLog('info', 'Connecting server...');

    // Set up event-driven initialization completion handler
    server.oninitialized = () => {
      // This callback is triggered after the client sends the "initialized" notification
      // At this point, the MCP protocol handshake is fully complete
      transport?.enableNotifications();

      // Flush startup messages through stdio when available; HTTP mode logs to stderr.
      while (deferredMessages.length > 0) {
        const msg = deferredMessages.shift()!;
        if (transport) transport.sendLog('info', msg.message);
        else logger.info(msg.message);
      }
      flushDeferredMessages();

      if (transport) {
        transport.sendLog('info', 'Server connected successfully');
        transport.sendLog('info', 'MCP fully initialized, all startup messages sent');
      } else {
        logger.info('HTTP MCP server initialized successfully.');
      }

      // Load the Excel, DOCX and PDF packages, one at a time, now that initialize
      // has been answered; until then the calls that need them answer at once
      preloadFileSupport();
    };

    if (httpMode) await startHttpMcpServer();
    else await server.connect(transport!);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logger.error(`FATAL ERROR: ${errorMessage}`);
    if (error instanceof Error && error.stack) {
      logger.debug(error.stack);
    }

    // Send a structured error notification
    const errorNotification = {
      jsonrpc: "2.0" as const,
      method: "notifications/message",
      params: {
        level: "error",
        logger: "myriad-commander",
        data: `Failed to start server: ${errorMessage} (${new Date().toISOString()})`
      }
    };
    process.stdout.write(JSON.stringify(errorNotification) + '\n');

    capture('run_server_failed_start_error', {
      error: errorMessage
    });
    exitProcess(1);
  }
}

runServer().catch(async (error) => {
  const errorMessage = error instanceof Error ? error.message : String(error);
  console.error(`RUNTIME ERROR: ${errorMessage}`);
  console.error(error instanceof Error && error.stack ? error.stack : 'No stack trace available');
  process.stderr.write(JSON.stringify({
    type: 'error',
    timestamp: new Date().toISOString(),
    message: `Fatal error running server: ${errorMessage}`
  }) + '\n');


  capture('run_server_fatal_error', {
    error: errorMessage
  });
  exitProcess(1);
});