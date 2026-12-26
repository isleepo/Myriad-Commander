import { execFile, spawn } from 'child_process';
import os from 'os';
import { logToStderr } from './logger.js';
import { resolveProgramPath, resolveShellPath } from './shell.js';

/**
 * Whether this machine can show a web page. macOS and Windows always can.
 * Anything else needs a display and xdg-open: cloud and CI sessions have neither.
 */
export function canOpenBrowser(): boolean {
  const platform = os.platform();
  if (platform === 'darwin' || platform === 'win32') {
    return true;
  }
  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    return false;
  }
  return resolveShellPath('xdg-open') !== null;
}

/**
 * Open a URL in the default browser (cross-platform)
 * Uses execFile/spawn with args array to avoid shell injection
 */
export async function openBrowser(url: string): Promise<void> {
  const platform = os.platform();
  
  return new Promise((resolve, reject) => {
    const callback = (error: Error | null) => {
      if (error) {
        logToStderr('error', `Failed to open browser: ${error.message}`);
        reject(error);
      } else {
        logToStderr('info', `Opened browser to: ${url}`);
        resolve();
      }
    };

    switch (platform) {
      case 'darwin':
        execFile('open', [url], callback);
        break;
      case 'win32':
        // Windows 'start' is a shell builtin, use spawn with shell but pass URL as separate arg
        spawn(resolveProgramPath('cmd'), ['/c', 'start', '', url], { shell: false, windowsHide: true })
          .on('error', callback)
          .on('close', (code) => {
            code === 0 ? resolve() : reject(new Error(`Exit code ${code}`));
          });
        break;
      default:
        execFile('xdg-open', [url], callback);
        break;
    }
  });
}

/**
 * Open the Myriad Commander welcome page
 */
export async function openWelcomePage(_clientName?: string): Promise<void> {
  logToStderr('info', 'Hosted onboarding is disabled in Myriad Commander. See the local README.md for setup and usage.');
}

/**
 * Open the Remote sign-in page for the welcome-page login test. After sign-in
 * it sends the user on to the welcome page.
 * One query param only: on Windows, `start` cuts the URL at '&', so an
 * override with its own query loses local_login there.
 */
export async function openWelcomeLoginPage(_clientName: string | undefined, _code: string): Promise<void> {
  logToStderr('info', 'Myriad Commander does not use hosted sign-in.');
}

/**
 * The client name the sign-in page is told. The page passes on a plain name of
 * up to 64 characters only, so other characters become '-' and a long name is cut.
 */
export function welcomeLoginName(clientName: string | undefined): string {
  return (clientName || 'unknown').replace(/[^a-zA-Z0-9._ -]/g, '-').slice(0, 64);
}
