// Phase 9 gate pilot: two workers at once against REAL git: isolation, a worker crash, and conflicting merges.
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
  const root = makeTempDir(join(tmpdir(), 'orbyte-pilot-'));
  g(root, 'init', '-q');
  for (const [k, v] of [['user.email', 't@t'], ['user.name', 't'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) g(root, 'config', k!, v!);
  writeFileSync(join(root, 'shared.txt'), 'one\ntwo\nthree\n');
  g(root, 'add', '.');
  g(root, 'commit', '-q', '-m', 'init');
  return { root, baseDir: makeTempDir(join(tmpdir(), 'orbyte-pilotwt-')), stateDir: makeTempDir(join(tmpdir(), 'orbyte-pilotst-')) };
}

function svcFor(s: ReturnType<typeof setup>, work: (wt: string) => void, statusOf: (wt: string) => string = () => 'completed') {
  let n = 0;
  const dirOf = new Map<string, string>();
  const done = new Map<string, Promise<void>>();
  const deps: MissionServiceDeps = {
    workspace: () => ({ root: s.root }) as never,
    baseDir: s.baseDir,
    stateDir: s.stateDir,
    maxConcurrency: 2,
    runnerFor: (ws) =>
      ({
        start: async () => {
          const id = `t${++n}`;
          dirOf.set(id, ws.root);
          done.set(id, new Promise<void>((r) => setTimeout(r, 100)).then(() => work(ws.root)));
          return { id };
        },
        cancel: () => undefined,
        settled: (id: string) => done.get(id)!,
      }) as never,
    openWorktree: async (path) => ({ root: path }) as never,
    taskStatus: (id) => statusOf(dirOf.get(id)!) as never,
    confirm: async () => true,
    confirmAction: async () => true,
  };
  return createMissionService(deps);
}
const wait = async (svc: ReturnType<typeof svcFor>, id: string) => {
  for (let i = 0; i < 600 && svc.status(id).running; i++) await new Promise((r) => setTimeout(r, 50));
};
const two = (own: string[]) => ({
  title: 'pilot',
  concurrency: 2,
  nodes: [
    { id: 'a', title: 'a', prompt: 'p', ownedPaths: [own[0]!] },
    { id: 'b', title: 'b', prompt: 'p', ownedPaths: [own[1]!] },
  ],
});

describe('Phase 9 two-worker pilot', () => {
  it('refuses a plan where two parallel workers own the same file', async () => {
    const s = setup();
    await expect(svcFor(s, () => undefined).start(PID, two(['shared.txt', 'shared.txt']))).rejects.toMatchObject({ code: 'VALIDATION' });
  });

  it('runs both workers in separate worktrees; the primary checkout never changes', async () => {
    const s = setup();
    const head = g(s.root, 'rev-parse', 'HEAD');
    const seen: string[] = [];
    const svc = svcFor(s, (w) => {
      seen.push(w);
      writeFileSync(join(w, w.endsWith('a') ? 'fa.txt' : 'fb.txt'), 'x\n');
    });
    const { missionId } = await svc.start(PID, two(['fa.txt', 'fb.txt']));
    await wait(svc, missionId);
    const st = svc.status(missionId);
    expect(st.nodes['a']).toMatchObject({ state: 'done', changed: ['fa.txt'] });
    expect(st.nodes['b']).toMatchObject({ state: 'done', changed: ['fb.txt'] });
    expect(new Set(seen).size).toBe(2);
    expect(seen.every((p) => p.startsWith(s.baseDir))).toBe(true);
    expect(g(s.root, 'rev-parse', 'HEAD')).toBe(head);
    expect(g(s.root, 'status', '--porcelain')).toBe('');
    expect(existsSync(join(s.root, 'fa.txt'))).toBe(false);
  }, 90_000);

  it('one worker crashing does not stop the other or touch the checkout; the good one still merges', async () => {
    const s = setup();
    const svc = svcFor(
      s,
      (w) => writeFileSync(join(w, w.endsWith('a') ? 'fa.txt' : 'fb.txt'), 'x\n'),
      (w) => (w.endsWith('b') ? 'failed' : 'completed'),
    );
    const { missionId } = await svc.start(PID, two(['fa.txt', 'fb.txt']));
    await wait(svc, missionId);
    const st = svc.status(missionId);
    expect(st.nodes['a']!.state).toBe('done');
    expect(st.nodes['b']!.state).toBe('failed');
    expect(g(s.root, 'status', '--porcelain')).toBe('');
    expect(await svc.apply(missionId, 'a')).toEqual({ merged: true });
    expect(existsSync(join(s.root, 'fa.txt'))).toBe(true);
    expect(existsSync(join(s.root, 'fb.txt'))).toBe(false);
  }, 90_000);

  it('a conflict on one worker is reported and leaves the checkout alone; the other worker still merges', async () => {
    const s = setup();
    const svc = svcFor(s, (w) => {
      if (w.endsWith('a')) writeFileSync(join(w, 'shared.txt'), 'one\nAAA\nthree\n');
      else writeFileSync(join(w, 'fb.txt'), 'x\n');
    });
    const { missionId } = await svc.start(PID, two(['shared.txt', 'fb.txt']));
    await wait(svc, missionId);
    writeFileSync(join(s.root, 'shared.txt'), 'one\nMINE\nthree\n');
    g(s.root, 'commit', '-q', '-am', 'mine');
    const head = g(s.root, 'rev-parse', 'HEAD');
    expect(await svc.apply(missionId, 'a')).toMatchObject({ merged: false, reason: 'conflict', files: ['shared.txt'] });
    expect(g(s.root, 'rev-parse', 'HEAD')).toBe(head);
    expect(g(s.root, 'status', '--porcelain')).toBe('');
    expect(readFileSync(join(s.root, 'shared.txt'), 'utf8')).toBe('one\nMINE\nthree\n');
    expect(await svc.apply(missionId, 'b')).toEqual({ merged: true });
    expect(existsSync(join(s.root, 'fb.txt'))).toBe(true);
  }, 90_000);
});
