// Phase 2 gate: terminal sessions run in the workspace, output is redacted, and kill leaves no process behind.
import { realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { descendants, isAlive, processTable } from '../../src/main/process';
import { createTerminalManager, MAX_TERMINALS, terminalEnv, type SpawnPty, type TerminalManager } from '../../src/main/pty';
import { createRedactor } from '../../src/main/redact';
import { makeTempDir } from '../fixtures/temp-dirs';

const SECRET = 'sk-test-terminal-SECRET-0123456789abcdef';
const win = process.platform === 'win32';
const managers: TerminalManager[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const m of managers.splice(0)) await m.killAll();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(cwd: string | null = realpathSync.native(makeTempDir(join(tmpdir(), 'orbyte-pty-'))), spawn?: SpawnPty) {
  if (cwd) dirs.push(cwd);
  const redactor = createRedactor();
  redactor.register(SECRET);
  let out = '';
  const exits: number[] = [];
  const m = createTerminalManager({
    sink: { data: (e) => (out += e.data), exit: (e) => exits.push(e.id) },
    redactor,
    cwd: () => cwd,
    ...(spawn ? { spawn } : {}),
  });
  managers.push(m);
  const waitFor = async (re: RegExp, ms = 15000) => {
    const end = Date.now() + ms;
    while (!re.test(out)) {
      if (Date.now() > end) throw new Error(`timeout waiting for ${re}; got: ${out.slice(-400)}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  return { m, cwd, out: () => out, exits, waitFor };
}

describe('terminalEnv', () => {
  it('drops Electron/Orbyte control variables and keeps the rest', () => {
    const env = terminalEnv({ PATH: 'C:\\bin', ELECTRON_RUN_AS_NODE: '1', ORBYTE_E2E_WORKSPACE: 'x', NODE_OPTIONS: '--inspect', HOME: 'h' });
    expect(env).toMatchObject({ PATH: 'C:\\bin', HOME: 'h', TERM_PROGRAM: 'Orbyte' });
    expect(Object.keys(env)).not.toContain('ELECTRON_RUN_AS_NODE');
    expect(Object.keys(env)).not.toContain('ORBYTE_E2E_WORKSPACE');
    expect(Object.keys(env)).not.toContain('NODE_OPTIONS');
  });
});

describe('terminal manager', () => {
  it('refuses to start without an open folder, and caps the session count', () => {
    expect(() => setup(null).m.create(80, 24)).toThrow(expect.objectContaining({ code: 'NO_WORKSPACE' }));
    const fake: SpawnPty = () => ({ pid: 1, onData: () => undefined, onExit: () => undefined }) as never;
    const { m } = setup(undefined, fake);
    for (let i = 0; i < MAX_TERMINALS; i++) m.create(80, 24);
    expect(() => m.create(80, 24)).toThrow(expect.objectContaining({ code: 'BUSY' }));
    expect(() => m.write(999, 'x')).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
    managers.pop(); // fake ptys have nothing to kill
  });

  it('redacts a secret split across two output chunks', async () => {
    let emit: (s: string) => void = () => undefined;
    let exit: (e: { exitCode: number }) => void = () => undefined;
    const fake: SpawnPty = () =>
      ({ pid: 1, onData: (cb: typeof emit) => (emit = cb), onExit: (cb: typeof exit) => (exit = cb) }) as never;
    const t = setup(undefined, fake);
    t.m.create(80, 24);
    for (const [a, b] of [
      [SECRET.slice(0, 9), SECRET.slice(9)], // registered value
      ['token ghp_abcdefghij', 'klmnopqrstuvwxyz0123456789 done'], // known pattern, no registration
    ]) {
      emit(`before ${a}`);
      await new Promise((r) => setTimeout(r, 20)); // past the 16 ms batch, inside the 30 ms hold
      emit(`${b} after\r\n`);
    }
    emit('tail ghp_'); // a held tail is released when the shell exits
    exit({ exitCode: 0 });
    const out = t.out();
    expect(out).not.toContain('sk-test-terminal-SECRET');
    expect(out).not.toContain('ghp_abcdefghij');
    expect(out.match(/\[REDACTED\]/g)).toHaveLength(2);
    expect(out).toContain('before ');
    expect(out).toContain(' done after');
    expect(out.endsWith('tail ghp_')).toBe(true);
    managers.pop();
  });

  it('redacts a registered secret whose halves arrive far more than the hold time apart', async () => {
    let emit: (s: string) => void = () => undefined;
    let exit: (e: { exitCode: number }) => void = () => undefined;
    const fake: SpawnPty = () =>
      ({ pid: 1, onData: (cb: typeof emit) => (emit = cb), onExit: (cb: typeof exit) => (exit = cb) }) as never;
    const t = setup(undefined, fake);
    t.m.create(80, 24);
    emit(`key=${SECRET.slice(0, 12)}`);
    await new Promise((r) => setTimeout(r, 250)); // well past FLUSH_MS and HOLD_MS
    expect(t.out()).not.toContain(SECRET.slice(0, 12));
    emit(`${SECRET.slice(12)}
`);
    exit({ exitCode: 0 });
    expect(t.out()).not.toContain('sk-test-terminal');
    expect(t.out()).toContain('key=[REDACTED]');
    managers.pop();
  });

  it('releases a held secret prefix when the shell exits without finishing it', async () => {
    let emit: (s: string) => void = () => undefined;
    let exit: (e: { exitCode: number }) => void = () => undefined;
    const fake: SpawnPty = () =>
      ({ pid: 1, onData: (cb: typeof emit) => (emit = cb), onExit: (cb: typeof exit) => (exit = cb) }) as never;
    const t = setup(undefined, fake);
    t.m.create(80, 24);
    emit('ok sk-test-term');
    await new Promise((r) => setTimeout(r, 100));
    exit({ exitCode: 0 });
    expect(t.out()).toBe('ok sk-test-term');
    managers.pop();
  });

  it.runIf(win)('runs PowerShell in the workspace and redacts secrets from output', { timeout: 30000, retry: 2 }, async () => {
    const t = setup();
    const { id } = t.m.create(120, 30);
    t.m.write(id, `Write-Output ("ORB" + "YTE_OK:" + (Get-Location).Path)\r`);
    await t.waitFor(/ORBYTE_OK:/);
    expect(t.out()).toContain(t.cwd!);
    t.m.write(id, `Write-Output ("sk-test-terminal-" + "SECRET-0123456789abcdef")\r`);
    await t.waitFor(/\[REDACTED\]/);
    expect(t.out()).not.toContain(SECRET);
    t.m.resize(id, 100, 20);
    // ConPTY's console agent can fail with "AttachConsole failed" when many consoles start at once (full parallel
    // suite); that is the OS under load, not Orbyte, so a fresh shell gets two more tries.
  });

  it.runIf(win)('kill removes the shell and its child processes', async () => {
    const t = setup();
    const { id, pid } = t.m.create(80, 24);
    t.m.write(id, 'ping -n 60 127.0.0.1\r');
    let tree: number[] = [];
    const end = Date.now() + 15000;
    while (Date.now() < end) {
      tree = descendants(pid, await processTable());
      if (tree.length >= 2) break; // conhost/OpenConsole + ping
      await new Promise((r) => setTimeout(r, 200));
    }
    expect(tree.length).toBeGreaterThan(0);
    const res = await t.m.kill(id);
    expect(res).toEqual({ killed: true, survivors: 0 });
    expect([pid, ...tree].filter(isAlive)).toEqual([]);
    expect(t.m.count).toBe(0);
    expect(await t.m.kill(id)).toEqual({ killed: false, survivors: 0 });
  }, 30000);

  it.runIf(win)('reports exit when the shell ends on its own', async () => {
    const t = setup();
    const { id } = t.m.create(80, 24);
    t.m.write(id, 'exit 3\r');
    const end = Date.now() + 15000;
    while (!t.exits.includes(id) && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    expect(t.exits).toContain(id);
    expect(t.m.count).toBe(0);
  }, 30000);
});
