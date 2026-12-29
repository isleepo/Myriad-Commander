import process from 'node:process';

export function createTerminalResizeHandler(
  render: () => void,
  debounceMs = 220,
  getSize: () => { rows: number; columns: number } = () => ({ rows: process.stdout.rows || 24, columns: process.stdout.columns || 80 }),
): { handle: () => void; cancel: () => void } {
  let timer: NodeJS.Timeout | undefined;
  const initialSize = getSize();
  let lastRows = initialSize.rows;
  let lastColumns = initialSize.columns;
  const handle = (): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      const { rows, columns } = getSize();
      if (rows === lastRows && columns === lastColumns) return;
      lastRows = rows;
      lastColumns = columns;
      render();
    }, debounceMs);
  };
  const cancel = (): void => {
    if (timer) clearTimeout(timer);
    timer = undefined;
  };
  return { handle, cancel };
}

const enabled = process.env.NO_COLOR === undefined && process.env.FORCE_COLOR !== '0';
const code = (value: string) => enabled ? value : '';
const reset = code('\x1b[0m');
const cyan = code('\x1b[38;5;81m');
const muted = code('\x1b[38;5;245m');
const bold = code('\x1b[1m');
const selectedBg = code('\x1b[48;5;24m');
const selectedFg = code('\x1b[38;5;255m');
const green = code('\x1b[38;5;114m');
const yellow = code('\x1b[38;5;221m');
const red = code('\x1b[38;5;203m');

export function uiWidth(max = 104): number {
  return Math.max(16, Math.min(process.stdout.columns || 80, max));
}

export function uiRule(width: number, glyph = '─'): string {
  return muted + glyph.repeat(Math.max(4, width)) + reset;
}

export function uiHeader(section: string, subtitle: string, width: number): string[] {
  const inner = Math.max(8, width - 4);
  const title = width < 30 ? ' MC ' : width < 46 ? ' MYRIAD ' : ' MYRIAD COMMANDER ';
  const top = '  ╭' + '─'.repeat(Math.max(2, inner - title.length)) + title + '╮';
  const name = '  ' + cyan + bold + section.toUpperCase().slice(0, inner) + reset;
  const sub = '  ' + muted + subtitle.slice(0, inner) + reset;
  const bottom = '  ╰' + '─'.repeat(inner) + '╯';
  return ['', muted + top + reset, name, sub, bottom, ''];
}

export function uiSection(label: string, width: number): string {
  const available = Math.max(2, width - 10);
  const text = ' ' + label.toUpperCase().slice(0, available) + ' ';
  return '  ' + cyan + bold + text + reset + muted + '─'.repeat(Math.max(2, width - text.length - 4)) + reset;
}

export function uiChoice(label: string, active: boolean, width: number, _detail = ''): string {
  const marker = active ? '▸ ' : '  ';
  const text = marker + label;
  const available = Math.max(1, width - 4);
  const clipped = text.length > available ? text.slice(0, available - 1) + '…' : text;
  const padded = clipped.padEnd(available);
  if (active) return '  ' + selectedBg + selectedFg + bold + padded + reset;
  return '  ' + code('\x1b[38;5;252m') + padded + reset;
}

export function uiStatus(value: string, width: number, tone: 'info' | 'success' | 'warning' | 'danger' = 'info'): string {
  const color = tone === 'success' ? green : tone === 'warning' ? yellow : tone === 'danger' ? red : cyan;
  const prefix = tone === 'success' ? '● ' : tone === 'warning' ? '▲ ' : tone === 'danger' ? '■ ' : '◆ ';
  const text = prefix + value;
  return '  ' + color + text.slice(0, Math.max(1, width - 4)) + reset;
}

export function uiFooter(value: string, width: number): string[] {
  const line = value.length > width - 4 ? value.slice(0, width - 5) + '…' : value;
  return ['', '  ' + uiRule(width - 4), '  ' + muted + line + reset];
}

export function uiPanel(label: string, lines: string[], width: number): string[] {
  const inner = Math.max(8, width - 8);
  const out = ['  ╭─ ' + cyan + bold + label.toUpperCase() + reset + ' ' + muted + '─'.repeat(Math.max(1, inner - label.length)) + '╮'];
  for (const line of lines) {
    const plain = line.replace(/\x1b\[[0-9;]*m/g, '');
    const clipped = plain.length > inner ? plain.slice(0, inner - 1) + '…' : plain;
    out.push('  ' + muted + '│' + reset + ' ' + clipped.padEnd(inner) + muted + ' │' + reset);
  }
  out.push('  ' + muted + '╰' + '─'.repeat(inner + 2) + '╯' + reset);
  return out;
}
