// Phase 9: mission service against REAL git temp repos; the TaskRunner is a fake that writes into the worktree it is given.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createMissionService, type MissionServiceDeps } from '../../src/main/mission/service';
import { makeTempDir } from '../fixtures/temp-dirs';

const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8' });
const PID = '00000000-0000-4000-8000-000000000000';

function repo(commit = true) {
  const root = makeTempDir(join(tmpdir(), 'orbyte-msvc-'));
  g(root, 'init', '-q');
  g(root, 'config', 'user.email', 't@t');
  g(root, 'config', 'user.name', 't');
  g(root, 'config', 'commit.gpgsign', 'false');
  if (commit) {
    writeFileSync(join(root, 'a.txt'), 'a\n');
    g(root, 'add', '.');
    g(root, 'commit', '-q', '-m', 'init');
  }
  return { root, baseDir: makeTempDir(join(tmpdir(), 'orbyte-msvcwt-')) };
}

const plan = { title: 'm', nodes: [{ id: 'a', title: 'a', prompt: 'do a', ownedPaths: ['out.txt'] }] };

function make(root: string, baseDir: string, over: Partial<MissionServiceDeps> & { hold?: Promise<void>; status?: string } = {}) {
  const started: string[] = [];
  const cancelled: string[] = [];
  let n = 0;
  const done = new Map<string, Promise<void>>();
  const deps: MissionServiceDeps = {
    workspace: () => ({ root }) as never,
    baseDir,
    runnerFor: (ws) =>
      ({
        start: async () => {
          const id = `t${++n}`;
          started.push(ws.root);
          done.set(
            id,
            (async () => {
              await over.hold;
              if (!cancelled.includes(id)) writeFileSync(join(ws.root, 'out.txt'), 'x\n');
            })(),
          );
          return { id };
        },
        cancel: (id: string) => void cancelled.push(id),
        settled: (id: string) => done.get(id)!,
      }) as never,
    openWorktree: async (path) => ({ root: path }) as never,
    taskStatus: (id) => (cancelled.includes(id) ? 'cancelled' : (over.status ?? 'completed')),
    confirm: async () => true,
    confirmAction: async () => true,
    ...over,
  };
  return { svc: createMissionService(deps), started, cancelled };
}

const finish = async (svc: ReturnType<typeof createMissionService>, id: string) => {
  for (let i = 0; i < 400 && svc.status(id).running; i++) await new Promise((r) => setTimeout(r, 50));
  return svc.status(id);
};

describe('Phase 9 mission service', () => {
  it('runs a worker in its worktree, leaves the primary checkout clean, hides the absolute path', async () => {
    const { root, baseDir } = repo();
    const { svc, started } = make(root, baseDir);
    const { missionId } = await svc.start(PID, plan);
    const s = await finish(svc, missionId);
    expect(s.nodes['a']).toMatchObject({ state: 'done', changed: ['out.txt'] });
    expect(JSON.stringify(s)).not.toContain(baseDir);
    expect(started[0]!.startsWith(baseDir)).toBe(true);
    expect(g(root, 'status', '--porcelain')).toBe('');
    expect(existsSync(join(root, 'out.txt'))).toBe(false);
  }, 60_000);

  it('marks the node failed when the agent run does not complete', async () => {
    const { root, baseDir } = repo();
    const { svc } = make(root, baseDir, { status: 'failed' });
    const s = await finish(svc, (await svc.start(PID, plan)).missionId);
    expect(s.nodes['a']).toMatchObject({ state: 'failed', error: 'Agent run failed' });
  }, 60_000);

  it('refuses: no folder, invalid plan, non-repo, empty repo, declined confirm, second live mission', async () => {
    const { root, baseDir } = repo();
    await expect(make(root, baseDir, { workspace: () => null }).svc.start(PID, plan)).rejects.toMatchObject({ code: 'NO_WORKSPACE' });
    await expect(make(root, baseDir).svc.start(PID, { title: 'x', nodes: [] })).rejects.toMatchObject({ code: 'VALIDATION' });
    const plain = makeTempDir(join(tmpdir(), 'orbyte-plain-'));
    mkdirSync(plain, { recursive: true });
    await expect(make(plain, baseDir).svc.start(PID, plan)).rejects.toMatchObject({ code: 'VALIDATION' });
    const empty = repo(false);
    await expect(make(empty.root, empty.baseDir).svc.start(PID, plan)).rejects.toMatchObject({ code: 'VALIDATION' });
    const confirm = vi.fn(async () => false);
    const declined = make(root, baseDir, { confirm });
    await expect(declined.svc.start(PID, plan)).rejects.toMatchObject({ code: 'VALIDATION' });
    expect(declined.started).toHaveLength(0);
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const busy = make(root, baseDir, { hold });
    const { missionId } = await busy.svc.start(PID, plan);
    await expect(busy.svc.start(PID, plan)).rejects.toMatchObject({ code: 'BUSY' });
    release();
    await finish(busy.svc, missionId);
  }, 60_000);

  it('cancel stops the task and shutdown leaves nothing running', async () => {
    const { root, baseDir } = repo();
    const hold = new Promise<void>((r) => setTimeout(r, 4000));
    const { svc, cancelled, started } = make(root, baseDir, { hold });
    const { missionId } = await svc.start(PID, plan);
    for (let i = 0; i < 400 && started.length === 0; i++) await new Promise((r) => setTimeout(r, 50)); // worktree creation can be slow under load
    expect(svc.cancel(missionId)).toEqual({ cancelled: true });
    await svc.shutdown();
    expect(svc.active).toBe(0);
    expect(cancelled.length).toBeGreaterThan(0);
    expect(svc.status(missionId).nodes['a']!.state).toBe('cancelled');
    expect(() => svc.status('nope')).toThrow();
  }, 60_000);
});
