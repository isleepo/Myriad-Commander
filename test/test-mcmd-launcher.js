import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

const launcher = await fs.readFile(new URL('../scripts/termux/mcmd', import.meta.url), 'utf8');

test('bare mcmd opens the MC main menu by default', () => {
  assert.ok(launcher.includes('if [[ "${1:-menu}" == "menu" || "${1:-menu}" == "ui" ]]'));
  assert.ok(launcher.includes('exec node dist/terminal-ui/menu.js'));
  assert.ok(launcher.includes('  nexus)'));
  assert.ok(launcher.includes('exec node dist/terminal-ui/nexus.js'));
});

test('mcmd start skips the menu and starts the background worker', () => {
  assert.match(launcher, /start\|quick\)[\s\S]*?start_worker_mode/);
});

test('relay ownership can be disabled persistently without stopping local MCP', () => {
  assert.ok(launcher.includes('RELAY_DISABLED_FILE="$STATE/relay.disabled"'));
  assert.match(launcher, /relay-stop\)[\s\S]*?touch "\$RELAY_DISABLED_FILE"[\s\S]*?stop_relay_agent[\s\S]*?Local MCP server was left running/);
  assert.match(launcher, /if \[\[ -e "\$RELAY_DISABLED_FILE" \]\]; then[\s\S]*?Private relay: disabled on this device/);
  assert.match(launcher, /if \[\[ -e "\$RELAY_DISABLED_FILE" \]\]; then[\s\S]*?Relay disabled by local ownership setting; stopping agent/);
});

test('relay-start explicitly re-enables relay ownership', () => {
  assert.match(launcher, /relay-start\)[\s\S]*?rm -f "\$RELAY_DISABLED_FILE"[\s\S]*?start_relay_agent/);
  assert.ok(launcher.includes('Relay ownership: disabled on this device'));
  assert.ok(launcher.includes('Relay ownership: enabled on this device'));
  assert.ok(launcher.includes('Device agent: disabled (relay ownership off)'));
});
