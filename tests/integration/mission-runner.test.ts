// Phase 9 slice: worktree manager and mission runner against REAL git in temp folders (a fake worker stands in for the agent).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createWorktreeManager } from '../../src/main/mission/worktree';
import { createMissionRunner, type WorkerContext, type WorkerOutcome } from '../../src/main/mission/runner';
import { makeTempDir } from '../fixtures/temp-dirs';

const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8' });

function repo() {
  const root = makeTempDir(join(tmpdir(), 'orbyte-mrepo-'));
  g(root, 'init', '-q');
  g(root, 'config', 'user.email', 't@t');
  g(root, 'config', 'user.name', 't');
  g(root, 'config', 'commit.gpgsign', 'false');
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'a.ts'), 'a\n');
  writeFileSync(join(root, 'README.md'), 'hi\n');
  g(root, 'add', '.');
  g(root, 'commit', '-q', '-m', 'init');
  const baseDir = makeTempDir(join(tmpdir(), 'orbyte-mwt-'));
  return { root, baseDir, mgr: createWorktreeManager({ repoRoot: root, baseDir }) };
}
const node = (id: string, o: Record<string, unknown> = {}) => ({ id, title: id, prompt: `do ${id}`, ...o });
const plan = (nodes: unknown[], extra: Record<string, unknown> = {}) => ({ title: 'm', nodes, ...extra });
const write = (c: WorkerContext, rel: string, text = 'x\n'): WorkerOutcome => {
  mkdirSync(join(c.tree.path, rel, '..'), { recursive: true });
  writeFileSync(join(c.tree.path, rel), text);
  return { ok: true };
};

describe('Phase 9 worktrees and mission runner', () => {
  it('a worker edits only its worktree: the primary checkout stays clean and the change is reported', async () => {
    const { root, mgr } = repo();
    const runner = createMissionRunner({ worktrees: mgr, runWorker: async (c) => write(c, 'src/new.ts') });
    const r = await runner.run('m1', plan([node('a', { ownedPaths: ['src'] })]));
    expect(r.nodes['a']).toMatchObject({ state: 'done', changed: ['src/new.ts'] });
    expect(g(root, 'status', '--porcelain')).toBe('');
    expect(existsSync(join(root, 'src', 'new.ts'))).toBe(false);
    expect(existsSync(join(r.nodes['a']!.tree!.path, 'src', 'new.ts'))).toBe(true); // kept for merge review
  }, 60_000);

  it('preflight reports dirty and untracked primary files; the worker copy starts from HEAD without them', async () => {
    const { root, mgr } = repo();
    writeFileSync(join(root, 'README.md'), 'edited\n');
    writeFileSync(join(root, 'scratch.txt'), 'u\n');
    const pf = await mgr.preflight();
    expect(pf.primaryDirty.sort()).toEqual(['README.md', 'scratch.txt']);
    const t = await mgr.create('m2', 'a');
    expect(readFileSync(join(t.path, 'README.md'), 'utf8').trim()).toBe('hi'); // trim: autocrlf may add CR on Windows
    expect(existsSync(join(t.path, 'scratch.txt'))).toBe(false);
    await mgr.remove(t);
  }, 60_000);

  it('refuses a worktree folder inside the project, a non-repo and an empty repo', async () => {
    const { root } = repo();
    const inside = createWorktreeManager({ repoRoot: root, baseDir: join(root, '.wt') });
    await expect(inside.create('m3', 'a')).rejects.toMatchObject({ code: 'VALIDATION' });
    const plain = makeTempDir(join(tmpdir(), 'orbyte-mplain-'));
    await expect(createWorktreeManager({ repoRoot: plain, baseDir: makeTempDir(join(tmpdir(), 'orbyte-mb-')) }).create('m3', 'a')).rejects.toMatchObject({ code: 'VALIDATION' });
    const empty = makeTempDir(join(tmpdir(), 'orbyte-mempty-'));
    g(empty, 'init', '-q');
    await expect(createWorktreeManager({ repoRoot: empty, baseDir: makeTempDir(join(tmpdir(), 'orbyte-mb-')) }).create('m3', 'a')).rejects.toMatchObject({ code: 'VALIDATION' });
  }, 60_000);

  it('a file changed outside the owned paths fails the node and removes its worktree; dependents are skipped', async () => {
    const { mgr, baseDir } = repo();
    const runner = createMissionRunner({ worktrees: mgr, runWorker: async (c) => write(c, 'README.md', 'sneaky\n') });
    const r = await runner.run('m4', plan([node('a', { ownedPaths: ['src'] }), node('b', { dependsOn: ['a'] })]));
    expect(r.nodes['a']!.state).toBe('failed');
    expect(r.nodes['a']!.error).toContain('README.md');
    expect(r.nodes['b']!.state).toBe('skipped');
    expect(existsSync(join(baseDir, 'm4', 'a'))).toBe(false);
    expect((await mgr.leftovers()).length).toBe(0);
  }, 60_000);

  it('a node with no owned paths may not change anything', async () => {
    const { mgr } = repo();
    const runner = createMissionRunner({ worktrees: mgr, runWorker: async (c) => write(c, 'src/x.ts') });
    const r = await runner.run('m5', plan([node('a')]));
    expect(r.nodes['a']!.state).toBe('failed');
  }, 60_000);

  it('times out a stuck worker and cleans up', async () => {
    const { mgr } = repo();
    const runner = createMissionRunner({ worktrees: mgr, runWorker: (c) => new Promise<WorkerOutcome>((res) => c.signal.addEventListener('abort', () => res({ ok: false, error: 'aborted' }))) });
    const r = await runner.run('m6', plan([node('a', { timeoutMs: 10_000 })]));
    expect(r.nodes['a']).toMatchObject({ state: 'failed' });
    expect(r.nodes['a']!.error).toContain('Timed out');
    expect((await mgr.leftovers()).length).toBe(0);
  }, 60_000);

  it('retries from a clean copy and succeeds on the second attempt', async () => {
    const { mgr } = repo();
    let calls = 0;
    const runner = createMissionRunner({
      worktrees: mgr,
      runWorker: async (c) => {
        calls++;
        if (calls === 1) {
          write(c, 'src/leftover.ts');
          return { ok: false, error: 'first try failed' };
        }
        expect(existsSync(join(c.tree.path, 'src', 'leftover.ts'))).toBe(false);
        return write(c, 'src/ok.ts');
      },
    });
    const r = await runner.run('m7', plan([node('a', { ownedPaths: ['src'], maxRetries: 1 })]));
    expect(r.nodes['a']).toMatchObject({ state: 'done', attempts: 2, changed: ['src/ok.ts'] });
  }, 60_000);

  it('cancel aborts the running worker, cancels the rest and leaves no worktree', async () => {
    const { mgr } = repo();
    let started!: () => void;
    const ready = new Promise<void>((r) => (started = r));
    const runner = createMissionRunner({
      worktrees: mgr,
      runWorker: (c) => {
        started();
        return new Promise<WorkerOutcome>((res) => c.signal.addEventListener('abort', () => res({ ok: false, error: 'aborted' })));
      },
    });
    const p = runner.run('m8', plan([node('a'), node('b', { dependsOn: ['a'] })]));
    await ready;
    expect(runner.cancel('m8')).toBe(true);
    const r = await p;
    expect(r.nodes['a']!.state).toBe('cancelled');
    expect(r.nodes['b']!.state).toBe('cancelled');
    expect((await mgr.leftovers()).length).toBe(0);
  }, 60_000);

  it('concurrency is capped at 1 by default even when the plan asks for 2; with cap 2 two workers overlap', async () => {
    const run = async (cap: number | undefined) => {
      const { mgr } = repo();
      let now = 0;
      let peak = 0;
      const runner = createMissionRunner({
        worktrees: mgr,
        maxConcurrency: cap,
        runWorker: async () => {
          now++;
          peak = Math.max(peak, now);
          // hold until a sibling overlaps (cap 2) or 2.5s pass; with cap 1 just a short pause. A fixed 150ms was timing-sensitive under load.
          const until = Date.now() + (cap === 2 ? 2500 : 150);
          while (Date.now() < until && !(cap === 2 && peak >= 2)) await new Promise((r) => setTimeout(r, 20));
          now--;
          return { ok: true };
        },
      });
      await runner.run('m9', plan([node('a'), node('b')], { concurrency: 2 }));
      return peak;
    };
    expect(await run(undefined)).toBe(1);
    expect(await run(2)).toBe(2);
  }, 60_000);

  it('recover marks interrupted nodes failed and lists leftover worktrees; cleanup removes them', async () => {
    const { mgr, root } = repo();
    const t = await mgr.create('m10', 'a');
    writeFileSync(join(t.path, 'half.txt'), 'partial\n');
    const runner = createMissionRunner({ worktrees: mgr, runWorker: async () => ({ ok: true }) });
    const { result, leftovers } = await runner.recover({
      missionId: 'm10',
      nodes: { a: { state: 'running', attempts: 1, changed: [] }, b: { state: 'pending', attempts: 0, changed: [] } },
    });
    expect(result.nodes['a']).toMatchObject({ state: 'failed', error: expect.stringContaining('restart') });
    expect(result.nodes['b']!.state).toBe('cancelled');
    expect(leftovers.map((l) => l.nodeId)).toEqual(['a']);
    expect(await runner.cleanup('m10')).toBe(1);
    expect((await mgr.leftovers()).length).toBe(0);
    expect(g(root, 'branch', '--list', 'orbyte/*').trim()).toBe('');
  }, 60_000);

  it('rejects an invalid plan before creating anything', async () => {
    const { mgr } = repo();
    const runner = createMissionRunner({ worktrees: mgr, runWorker: async () => ({ ok: true }) });
    await expect(runner.run('m11', plan([node('a', { dependsOn: ['a'] })]))).rejects.toThrow(/Invalid mission plan/);
    expect((await mgr.leftovers()).length).toBe(0);
  }, 60_000);
});
