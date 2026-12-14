// Antigravity's testing tools: the `agy mcp add` command lines and the not-installed path. The real agy is not run here.
import { describe, expect, it, vi } from 'vitest';
import { agyAddArgs, AGY_SERVER_NAMES, createAgyTestTools } from '../../src/main/agy-test-tools';

describe('agyAddArgs', () => {
  it('puts flags before the name and the command after --', () => {
    const lines = agyAddArgs({
      playwright: { command: 'C:/e/electron.exe', args: ['cli.js', '--isolated'], env: { ELECTRON_RUN_AS_NODE: '1' } },
      'chrome-devtools': { command: 'C:/e/electron.exe', args: ['dt.js', '--headless'] },
    });
    expect(lines[0]).toEqual(['mcp', 'add', '--env', 'ELECTRON_RUN_AS_NODE=1', AGY_SERVER_NAMES.playwright, '--', 'C:/e/electron.exe', 'cli.js', '--isolated']);
    expect(lines[1]).toEqual(['mcp', 'add', AGY_SERVER_NAMES['chrome-devtools'], '--', 'C:/e/electron.exe', 'dt.js', '--headless']);
    expect(agyAddArgs({})).toEqual([]);
  });
  it('reports agy missing and never asks or runs anything then', async () => {
    const confirm = vi.fn(async () => true);
    const t = createAgyTestTools({ servers: () => ({}), confirm, resolve: () => null });
    expect(await t.status()).toEqual({ available: false, enabled: false });
    expect(await t.set(true)).toEqual({ available: false, enabled: false });
    expect(confirm).not.toHaveBeenCalled();
  });
});
