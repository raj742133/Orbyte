// Phase 9: crash recovery, merge review, apply (no commit, never overwrites local edits) and discard, against REAL git.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createMissionService, type MissionServiceDeps } from '../../src/main/mission/service';
import { makeTempDir } from '../fixtures/temp-dirs';

const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8' });
const PID = '00000000-0000-4000-8000-000000000000';

function setup() {
  const root = makeTempDir(join(tmpdir(), 'orbyte-mmerge-'));
  g(root, 'init', '-q');
  g(root, 'config', 'user.email', 't@t');
  g(root, 'config', 'user.name', 't');
  g(root, 'config', 'commit.gpgsign', 'false');
  g(root, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(root, 'a.txt'), 'one\ntwo\nthree\n');
  g(root, 'add', '.');
  g(root, 'commit', '-q', '-m', 'init');
  return { root, baseDir: makeTempDir(join(tmpdir(), 'orbyte-mmwt-')), stateDir: makeTempDir(join(tmpdir(), 'orbyte-mmst-')) };
}

function svcFor(s: ReturnType<typeof setup>, work: (wtRoot: string) => void, confirmAction = async () => true) {
  let n = 0;
  const done = new Map<string, Promise<void>>();
  const deps: MissionServiceDeps = {
    workspace: () => ({ root: s.root }) as never,
    baseDir: s.baseDir,
    stateDir: s.stateDir,
    runnerFor: (ws) =>
      ({
        start: async () => {
          const id = `t${++n}`;
          done.set(id, Promise.resolve().then(() => work(ws.root)));
          return { id };
        },
        cancel: () => undefined,
        settled: (id: string) => done.get(id)!,
      }) as never,
    openWorktree: async (path) => ({ root: path }) as never,
    taskStatus: () => 'completed',
    confirm: async () => true,
    confirmAction,
  };
  return createMissionService(deps);
}
const plan = { title: 'm', nodes: [{ id: 'a', title: 'a', prompt: 'p', ownedPaths: ['out.txt', 'a.txt'] }] };
const wait = async (svc: ReturnType<typeof svcFor>, id: string) => {
  for (let i = 0; i < 400 && svc.status(id).running; i++) await new Promise((r) => setTimeout(r, 50));
};
const runOne = async (s: ReturnType<typeof setup>, work: (w: string) => void, confirmAction?: () => Promise<boolean>) => {
  const svc = svcFor(s, work, confirmAction);
  const { missionId } = await svc.start(PID, plan);
  await wait(svc, missionId);
  return { svc, missionId };
};
const addOut = (w: string) => writeFileSync(join(w, 'out.txt'), 'new\n');

describe('Phase 9 merge review, apply, discard and recovery', () => {
  it('review shows the diff; apply merges UNCOMMITTED into the checkout, once', async () => {
    const s = setup();
    const head = g(s.root, 'rev-parse', 'HEAD');
    const { svc, missionId } = await runOne(s, addOut);
    const rev = await svc.review(missionId, 'a');
    expect(rev.patch).toContain('out.txt');
    expect(rev.changed).toEqual(['out.txt']);
    expect(await svc.apply(missionId, 'a')).toEqual({ merged: true });
    expect(g(s.root, 'rev-parse', 'HEAD')).toBe(head); // nothing committed in the primary
    expect(readFileSync(join(s.root, 'out.txt'), 'utf8').trim()).toBe('new');
    expect(g(s.root, 'status', '--porcelain')).toContain('out.txt');
    expect(svc.status(missionId).nodes['a']!.merged).toBe(true);
    await expect(svc.apply(missionId, 'a')).rejects.toMatchObject({ code: 'VALIDATION' });
  }, 90_000);

  it('refuses when you have local edits to the same file, and when you decline', async () => {
    const s = setup();
    const { svc, missionId } = await runOne(s, addOut);
    writeFileSync(join(s.root, 'out.txt'), 'mine\n');
    expect(await svc.apply(missionId, 'a')).toMatchObject({ merged: false, reason: 'dirty', files: ['out.txt'] });
    expect(readFileSync(join(s.root, 'out.txt'), 'utf8').trim()).toBe('mine');
    const s2 = setup();
    const r2 = await runOne(s2, addOut, async () => false);
    expect(await r2.svc.apply(r2.missionId, 'a')).toMatchObject({ merged: false, reason: 'declined' });
    expect(existsSync(join(s2.root, 'out.txt'))).toBe(false);
  }, 90_000);

  it('a conflicting change is reported and the checkout is left exactly as it was', async () => {
    const s = setup();
    const { svc, missionId } = await runOne(s, (w) => writeFileSync(join(w, 'a.txt'), 'one\nWORKER\nthree\n'));
    writeFileSync(join(s.root, 'a.txt'), 'one\nMINE\nthree\n');
    g(s.root, 'commit', '-q', '-am', 'mine');
    const head = g(s.root, 'rev-parse', 'HEAD');
    expect(await svc.apply(missionId, 'a')).toMatchObject({ merged: false, reason: 'conflict', files: ['a.txt'] });
    expect(g(s.root, 'rev-parse', 'HEAD')).toBe(head);
    expect(g(s.root, 'status', '--porcelain')).toBe('');
    expect(readFileSync(join(s.root, 'a.txt'), 'utf8')).toBe('one\nMINE\nthree\n');
  }, 90_000);

  it('discard removes the worktrees and branches after a yes; merged files stay', async () => {
    const s = setup();
    const { svc, missionId } = await runOne(s, addOut);
    await svc.apply(missionId, 'a');
    expect(g(s.root, 'branch', '--list', `orbyte/${missionId}/a`).trim()).not.toBe('');
    expect(await svc.discard(missionId)).toEqual({ removed: 1 });
    expect(g(s.root, 'branch', '--list', `orbyte/${missionId}/a`).trim()).toBe('');
    expect(existsSync(join(s.baseDir, missionId, 'a'))).toBe(false);
    expect(existsSync(join(s.root, 'out.txt'))).toBe(true);
    expect(svc.status(missionId).nodes['a']!.branch).toBeUndefined();
  }, 90_000);

  it('two disjoint steps both merge, uncommitted, one after the other (the second must not undo the first)', async () => {
    const s = setup();
    const head = g(s.root, 'rev-parse', 'HEAD');
    // Each worktree folder is named after its step: step a adds out.txt, step b edits a.txt.
    const svc = svcFor(s, (w) => (w.endsWith('b') ? writeFileSync(join(w, 'a.txt'), 'one\nB\nthree\n') : addOut(w)));
    const two = { title: 'm', nodes: [{ id: 'a', title: 'a', prompt: 'p', ownedPaths: ['out.txt'] }, { id: 'b', title: 'b', prompt: 'p', ownedPaths: ['a.txt'] }] };
    const { missionId } = await svc.start(PID, two);
    await wait(svc, missionId);
    expect(await svc.apply(missionId, 'a')).toEqual({ merged: true });
    expect(await svc.apply(missionId, 'b')).toEqual({ merged: true });
    expect(readFileSync(join(s.root, 'out.txt'), 'utf8')).toBe('new\n');
    expect(readFileSync(join(s.root, 'a.txt'), 'utf8')).toBe('one\nB\nthree\n');
    expect(g(s.root, 'rev-parse', 'HEAD')).toBe(head);
    expect(existsSync(join(s.root, '.git', 'MERGE_HEAD'))).toBe(false);
  }, 90_000);

  it('after a restart: finished steps stay reviewable, interrupted steps are marked failed, bad files are ignored', async () => {
    const s = setup();
    const { svc: before, missionId } = await runOne(s, addOut);
    expect(before.status(missionId).nodes['a']!.state).toBe('done');
    writeFileSync(
      join(s.stateDir, 'mdeadbeef.json'),
      JSON.stringify({ missionId: 'mdeadbeef', nodes: { x: { state: 'running', attempts: 1, changed: [] }, y: { state: 'pending', attempts: 0, changed: [] } } }),
    );
    writeFileSync(join(s.stateDir, 'mbad.json'), '{ not json');
    writeFileSync(join(s.stateDir, 'mevil.json'), JSON.stringify({ missionId: 'other', nodes: {} })); // name must match its id
    const after = svcFor(s, addOut); // a fresh service = a restarted app
    const list = await after.list();
    expect(list.map((m) => m.missionId).sort()).toEqual([missionId, 'mdeadbeef'].sort());
    expect(after.status('mdeadbeef').nodes['x']).toMatchObject({ state: 'failed', error: 'Interrupted by an app restart' });
    expect(after.status('mdeadbeef').nodes['y']!.state).toBe('cancelled');
    expect(after.status(missionId).nodes['a']).toMatchObject({ state: 'done', branch: `orbyte/${missionId}/a` });
    expect((await after.review(missionId, 'a')).patch).toContain('out.txt');
    expect(await after.apply(missionId, 'a')).toEqual({ merged: true });
  }, 90_000);

  it('after a restart a step whose worktree was deleted can no longer be merged', async () => {
    const s = setup();
    const { missionId } = await runOne(s, addOut);
    g(s.root, 'worktree', 'remove', '--force', join(s.baseDir, missionId, 'a'));
    const after = svcFor(s, addOut);
    await after.list();
    expect(after.status(missionId).nodes['a']!.branch).toBeUndefined();
    await expect(after.apply(missionId, 'a')).rejects.toMatchObject({ code: 'VALIDATION' });
  }, 90_000);
});
