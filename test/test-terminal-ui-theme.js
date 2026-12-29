import test from 'node:test';
import assert from 'node:assert/strict';
import { createTerminalResizeHandler, uiChoice, uiFooter, uiHeader, uiPanel, uiRule, uiSection, uiStatus } from '../dist/terminal-ui/theme.js';

function plain(value) {
  return value.replace(/\x1b\[[0-9;]*m/g, '');
}

test('terminal resize bursts redraw once after dimensions settle and ignore duplicate sizes', async () => {
  let size = { rows: 40, columns: 80 };
  let renders = 0;
  const handler = createTerminalResizeHandler(() => { renders++; }, 15, () => size);
  handler.handle();
  size = { rows: 38, columns: 80 };
  handler.handle();
  size = { rows: 30, columns: 80 };
  handler.handle();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(renders, 1, 'resize animation is coalesced into one redraw');
  handler.handle();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(renders, 1, 'same-size resize notifications do not redraw');
  size = { rows: 30, columns: 72 };
  handler.handle();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(renders, 2, 'a real width change redraws');
  handler.cancel();
});

test('shared terminal theme stays inside narrow and standard phone widths', () => {
  for (const width of [16, 20, 28, 36, 44, 64, 80, 100]) {
    const output = [
      ...uiHeader('External Agents', 'Optional coding runtimes and integrations', width),
      uiSection('Installed runtimes', width),
      uiChoice('Claude Code  [AVAILABLE]', true, width),
      uiChoice('Gemini CLI  [NOT DETECTED]', false, width),
      uiRule(width - 4),
      uiStatus('Service is healthy and ready', width),
      ...uiFooter('↑/↓ navigate   Enter open   q back', width),
    ];
    for (const line of output) {
      assert.ok(plain(line).length <= width, `line exceeds ${width} columns: ${plain(line)}`);
    }
  }
});

test('selected and inactive rows retain the same visible width and contrast', () => {
  for (const width of [16, 28, 44, 80]) {
    const activeRaw = uiChoice('Nexus — GPT Chats', true, width);
    const inactiveRaw = uiChoice('Nexus — GPT Chats', false, width);
    const active = plain(activeRaw);
    const inactive = plain(inactiveRaw);
    assert.equal(active.length, inactive.length);
    assert.ok(active.length <= width);
    if (process.env.NO_COLOR === undefined && process.env.FORCE_COLOR !== '0') {
      assert.ok(activeRaw.includes('\x1b[48;5;24m'), 'selected rows use the high-contrast background');
      assert.ok(inactiveRaw.includes('\x1b[38;5;252m'), 'inactive labels stay bright enough to read');
    }
  }
});

test('detail panels fit at supported desktop and phone widths', () => {
  for (const width of [32, 36, 44, 64, 80]) {
    for (const line of uiPanel('Selected action', ['Show server, relay and supervisor status'], width)) {
      assert.ok(plain(line).length <= width, `panel line exceeds ${width}: ${plain(line)}`);
    }
  }
});
