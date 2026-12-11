// Phase 2 gate: fixture edit/save and Git diff through the real router; path security at the IPC boundary.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRouter, type Handlers } from '../../src/main/ipc/router';
import { which } from '../../src/main/process';
import { createWorkspaceSession, workspaceHandlers } from '../../src/main/workspace-session';
import { makeTempDir } from '../fixtures/temp-dirs';

const ORIGIN = 'app://orbyte/index.html';
const GIT = which('git');
let dir: string;
let safe: boolean;

const fakeTrash = async (abs: string) => rmSync(abs, { recursive: true, force: true });

function setup(pick: () => Promise<string | null> = async () => dir, trash: ((abs: string) => Promise<void>) | null = fakeTrash) {
  const handlers = workspaceHandlers(createWorkspaceSession(undefined, trash ?? undefined), pick) as unknown as Handlers;
  const dispatch = createRouter({ handlers, allowedOrigins: ['app://orbyte'], isSafeMode: () => safe });
  return (c: string, p?: unknown) => dispatch(c, ORIGIN, p);
}

beforeEach(() => {
  dir = realpathSync.native(makeTempDir(join(tmpdir(), 'orbyte-wsipc-')));
  safe = false;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('workspace IPC', () => {
  it('creates folders, renames without overwriting, and deletes through the trash hook', async () => {
    writeFileSync(join(dir, 'a.txt'), 'a');
    writeFileSync(join(dir, 'b.txt'), 'b');
    mkdirSync(join(dir, 'sub'));
    const call = setup();
    await call('workspace:open');
    expect(await call('workspace:mkdir', { path: 'newdir' })).toEqual({ ok: true, data: { ok: true } });
    expect(existsSync(join(dir, 'newdir'))).toBe(true);
    expect(await call('workspace:mkdir', { path: 'newdir' })).toMatchObject({ ok: false, code: 'CONFLICT' });
    expect(await call('workspace:mkdir', { path: 'missing/x' })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(await call('workspace:mkdir', { path: '' })).toMatchObject({ ok: false, code: 'PATH_REJECTED' });
    expect(await call('workspace:rename', { from: 'a.txt', to: 'c.txt' })).toMatchObject({ ok: true });
    expect(existsSync(join(dir, 'c.txt'))).toBe(true);
    expect(await call('workspace:rename', { from: 'c.txt', to: 'b.txt' })).toMatchObject({ ok: false, code: 'CONFLICT' });
    expect(readFileSync(join(dir, 'b.txt'), 'utf8')).toBe('b');
    expect(await call('workspace:rename', { from: 'sub', to: 'sub/inner' })).toMatchObject({ ok: false, code: 'PATH_REJECTED' });
    expect(await call('workspace:rename', { from: 'nope', to: 'x' })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(await call('workspace:rename', { from: 'c.txt', to: '../out.txt' })).toMatchObject({ ok: false, code: 'PATH_REJECTED' });
    expect(await call('workspace:delete', { path: 'c.txt' })).toMatchObject({ ok: true });
    expect(existsSync(join(dir, 'c.txt'))).toBe(false);
    expect(await call('workspace:delete', { path: 'c.txt' })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(await call('workspace:delete', { path: '' })).toMatchObject({ ok: false, code: 'PATH_REJECTED' });
  });

  it('refuses delete without a trash hook, and blocks all three in safe mode', async () => {
    writeFileSync(join(dir, 'a.txt'), 'a');
    const noTrash = setup(async () => dir, null);
    await noTrash('workspace:open');
    expect(await noTrash('workspace:delete', { path: 'a.txt' })).toMatchObject({ ok: false });
    expect(existsSync(join(dir, 'a.txt'))).toBe(true);
    const call = setup();
    await call('workspace:open');
    safe = true;
    for (const [c, p] of [['workspace:mkdir', { path: 'z' }], ['workspace:rename', { from: 'a.txt', to: 'q' }], ['workspace:delete', { path: 'a.txt' }]] as const)
      expect(await call(c, p)).toMatchObject({ ok: false, code: 'SAFE_MODE' });
    expect(existsSync(join(dir, 'a.txt'))).toBe(true);
  });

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

  it('lists files and searches text, skipping node_modules, .git and binaries', async () => {
    mkdirSync(join(dir, 'src'));
    mkdirSync(join(dir, 'node_modules'));
    mkdirSync(join(dir, '.git'));
    writeFileSync(join(dir, 'src', 'a.ts'), 'const Needle = 1;\nother\n');
    writeFileSync(join(dir, 'b.txt'), 'a needle here');
    writeFileSync(join(dir, 'node_modules', 'x.js'), 'needle');
    writeFileSync(join(dir, '.git', 'c'), 'needle');
    writeFileSync(join(dir, 'bin.dat'), Buffer.from([0, 1, 2, 110, 101, 101, 100, 108, 101]));
    const call = setup();
    expect(await call('workspace:files')).toMatchObject({ ok: false, code: 'NO_WORKSPACE' });
    await call('workspace:open');
    const f = await call('workspace:files');
    expect((f as { data: { files: string[] } }).data.files.sort()).toEqual(['b.txt', 'bin.dat', 'src/a.ts']);
    const ci = await call('workspace:search', { query: 'needle' });
    expect((ci as { data: { matches: unknown[] } }).data.matches).toEqual([
      { path: 'b.txt', line: 1, text: 'a needle here' },
      { path: 'src/a.ts', line: 1, text: 'const Needle = 1;' },
    ]);
    const cs = await call('workspace:search', { query: 'needle', caseSensitive: true });
    expect((cs as { data: { matches: { path: string }[] } }).data.matches.map((m) => m.path)).toEqual(['b.txt']);
    expect(await call('workspace:search', { query: '' })).toMatchObject({ ok: false });
    safe = true;
    expect(await call('workspace:files')).toMatchObject({ ok: true });
  });

  it('blocks saving in safe mode but still allows reading', async () => {
    writeFileSync(join(dir, 'a.txt'), 'x');
    const call = setup();
    await call('workspace:open');
    safe = true;
    expect(await call('workspace:read', { path: 'a.txt' })).toMatchObject({ ok: true });
    expect(await call('workspace:write', { path: 'a.txt', content: 'y', expectedHash: null })).toMatchObject({ ok: false, code: 'SAFE_MODE' });
  });

  it.runIf(GIT)('stages, unstages and commits without running repo hooks, and blocks all in safe mode', async () => {
    const g = (...a: string[]) => execFileSync(GIT!, ['-C', dir, ...a], { stdio: 'pipe' }).toString();
    g('init', '-q');
    g('config', 'user.email', 't@example.com');
    g('config', 'user.name', 'T');
    g('config', 'commit.gpgsign', 'false');
    writeFileSync(join(dir, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\ntouch "$(dirname "$0")/../hook-ran"\n', { mode: 0o755 });
    writeFileSync(join(dir, 'a.txt'), 'one\n');
    const call = setup();
    await call('workspace:open');
    expect(await call('git:stage', { paths: ['a.txt'] })).toMatchObject({ ok: true });
    expect(g('status', '--porcelain')).toContain('A  a.txt');
    expect(await call('git:unstage', { paths: ['a.txt'] })).toMatchObject({ ok: true });
    expect(g('status', '--porcelain')).toContain('?? a.txt');
    await call('git:stage', { paths: ['a.txt'] });
    const sd = await call('git:diff', { path: 'a.txt', staged: true });
    expect((sd as { data: { diff: string } }).data.diff).toContain('+one');
    expect(await call('git:commit', { message: '   ' })).toMatchObject({ ok: false });
    expect(await call('git:commit', { message: 'first' })).toMatchObject({ ok: true });
    expect(g('log', '--format=%s')).toBe('first\n');
    expect(existsSync(join(dir, '.git', 'hook-ran'))).toBe(false);
    expect(await call('git:commit', { message: 'nothing staged' })).toMatchObject({ ok: false });
    expect(await call('git:stage', { paths: ['../x'] })).toMatchObject({ ok: false, code: 'PATH_REJECTED' });
    expect(await call('git:stage', { paths: [] })).toMatchObject({ ok: false });
    safe = true;
    for (const [c, p] of [['git:stage', { paths: ['a.txt'] }], ['git:unstage', { paths: ['a.txt'] }], ['git:commit', { message: 'x' }]] as const)
      expect(await call(c, p)).toMatchObject({ ok: false, code: 'SAFE_MODE' });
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

  // scopedHandlers hands handlers `undefined` when projectId was the request's only field.
  it('optional-only git handlers tolerate an undefined request (stash, log, amend)', async () => {
    const g = (...a: string[]) => execFileSync(GIT!, ['-C', dir, ...a], { stdio: 'pipe' }).toString();
    g('init', '-q', '-b', 'main');
    g('config', 'user.email', 't@example.invalid');
    g('config', 'user.name', 'T');
    g('config', 'commit.gpgsign', 'false');
    writeFileSync(join(dir, 'a.txt'), 'one\n');
    g('add', '.');
    g('commit', '-q', '-m', 'init');
    const session = createWorkspaceSession(undefined, fakeTrash);
    const h = workspaceHandlers(session, async () => dir) as unknown as Record<string, (r: unknown) => Promise<{ ok: boolean }>>;
    await h['workspace:open']!(undefined);
    expect(await h['git:log']!(undefined)).toMatchObject({ commits: [{ subject: 'init' }] });
    writeFileSync(join(dir, 'a.txt'), 'two\n');
    expect(await h['git:stashPush']!(undefined)).toMatchObject({ ok: true });
    expect(g('stash', 'list')).toContain('stash@{0}');
    expect(await h['git:amend']!(undefined)).toMatchObject({ ok: true });
  });

  it('close() forgets the open folder so file calls fail until one is opened again', async () => {
    writeFileSync(join(dir, 'a.txt'), 'a');
    const session = createWorkspaceSession(undefined, fakeTrash);
    const h = workspaceHandlers(session, async () => dir) as unknown as Record<string, (r: unknown) => Promise<unknown>>;
    await h['workspace:open']!(undefined);
    expect(session.workspace()).not.toBeNull();
    session.close();
    expect(session.workspace()).toBeNull();
    expect(await h['workspace:current']!(undefined)).toBeNull();
    await h['workspace:open']!(undefined);
    expect(session.workspace()).not.toBeNull();
  });
});
