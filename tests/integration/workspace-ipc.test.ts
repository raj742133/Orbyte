// Phase 2 gate: fixture edit/save and Git diff through the real router; path security at the IPC boundary.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRouter, type Handlers } from '../../src/main/ipc/router';
import { which } from '../../src/main/process';
import { createWorkspaceSession, workspaceHandlers } from '../../src/main/workspace-session';

const ORIGIN = 'app://orbyte/index.html';
const GIT = which('git');
let dir: string;
let safe: boolean;

function setup(pick: () => Promise<string | null> = async () => dir) {
  const handlers = workspaceHandlers(createWorkspaceSession(), pick) as unknown as Handlers;
  const dispatch = createRouter({ handlers, allowedOrigins: ['app://orbyte'], isSafeMode: () => safe });
  return (c: string, p?: unknown) => dispatch(c, ORIGIN, p);
}

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'orbyte-wsipc-')));
  safe = false;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('workspace IPC', () => {
  it('requires an open folder, and a cancelled picker keeps none open', async () => {
    const call = setup(async () => null);
    expect(await call('workspace:list', { path: '' })).toMatchObject({ ok: false, code: 'NO_WORKSPACE' });
    expect(await call('workspace:open')).toEqual({ ok: true, data: null });
  });

  it('opens, lists, reads, saves with the loaded hash, and rejects a stale hash', async () => {
    writeFileSync(join(dir, 'a.txt'), 'one\r\n');
    const call = setup();
    expect(await call('workspace:open')).toMatchObject({ ok: true, data: { root: dir } });
    expect(await call('workspace:list', { path: '' })).toMatchObject({ ok: true, data: { entries: [{ name: 'a.txt', kind: 'file' }] } });
    const r = await call('workspace:read', { path: 'a.txt' });
    if (!r.ok) throw new Error(r.message);
    const loaded = r.data as { hash: string; eol: string };
    expect(loaded.eol).toBe('crlf');
    expect(await call('workspace:write', { path: 'a.txt', content: 'one\ntwo\n', expectedHash: loaded.hash })).toMatchObject({ ok: true });
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('one\r\ntwo\r\n');
    expect(await call('workspace:write', { path: 'a.txt', content: 'x', expectedHash: loaded.hash })).toMatchObject({ ok: false, code: 'CONFLICT' });
  });

  it('rejects traversal, absolute, ADS and device paths on every path channel', async () => {
    const call = setup();
    await call('workspace:open');
    for (const path of ['../x', 'C:/Windows/win.ini', '\\\\srv\\share', 'a.txt:stream', 'nul', 'con.txt']) {
      for (const c of ['workspace:list', 'workspace:read', 'git:diff']) {
        expect(await call(c, { path }), `${c} ${path}`).toMatchObject({ ok: false, code: 'PATH_REJECTED' });
      }
      expect(await call('workspace:write', { path, content: 'x', expectedHash: null })).toMatchObject({ ok: false, code: 'PATH_REJECTED' });
    }
  });

  it('blocks saving in safe mode but still allows reading', async () => {
    writeFileSync(join(dir, 'a.txt'), 'x');
    const call = setup();
    await call('workspace:open');
    safe = true;
    expect(await call('workspace:read', { path: 'a.txt' })).toMatchObject({ ok: true });
    expect(await call('workspace:write', { path: 'a.txt', content: 'y', expectedHash: null })).toMatchObject({ ok: false, code: 'SAFE_MODE' });
  });

  it.runIf(GIT)('a saved edit shows up in git status and git diff', async () => {
    const g = (...a: string[]) => execFileSync(GIT!, ['-C', dir, ...a], { stdio: 'pipe' });
    g('init', '-q');
    g('config', 'user.email', 't@example.com');
    g('config', 'user.name', 'T');
    writeFileSync(join(dir, 'a.txt'), 'one\n');
    g('add', '.');
    g('commit', '-q', '-m', 'init');
    const call = setup();
    await call('workspace:open');
    const r = await call('workspace:read', { path: 'a.txt' });
    if (!r.ok) throw new Error(r.message);
    await call('workspace:write', { path: 'a.txt', content: 'one\nedited\n', expectedHash: (r.data as { hash: string }).hash });
    expect(await call('git:status')).toMatchObject({ ok: true, data: { isRepo: true, files: [{ path: 'a.txt', worktree: 'M' }] } });
    const d = await call('git:diff', { path: 'a.txt' });
    expect(d).toMatchObject({ ok: true });
    expect((d as { data: { diff: string } }).data.diff).toContain('+edited');
  });
});
