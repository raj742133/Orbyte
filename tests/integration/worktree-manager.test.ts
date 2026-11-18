// Phase 9: the worktree manager (create, list, remove) against REAL git in throwaway temp repos only.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createMissionService } from '../../src/main/mission/service';
import { createWorktreeManager } from '../../src/main/mission/worktree';

const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8' });
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'orbyte-wtm-'));
  g(root, 'init', '-q', '-b', 'main');
  g(root, 'config', 'user.email', 't@t');
  g(root, 'config', 'user.name', 't');
  g(root, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(root, 'a.txt'), 'one\n');
  g(root, 'add', '.');
  g(root, 'commit', '-q', '-m', 'init');
  return { root, baseDir: mkdtempSync(join(tmpdir(), 'orbyte-wtm-base-')) };
}
const mgr = (s: ReturnType<typeof setup>) => createWorktreeManager({ repoRoot: s.root, baseDir: s.baseDir });

describe('worktree manager', () => {
  it('creates a manual worktree outside the checkout and lists it with dirty and ahead counts', async () => {
    const s = setup();
    const m = mgr(s);
    expect(await m.listAll()).toEqual([]);
    const t = await m.createManual('try-one');
    expect(t.path.startsWith(s.baseDir)).toBe(true);
    expect(t.branch).toBe('orbyte/manual/try-one');
    writeFileSync(join(t.path, 'new.txt'), 'x');
    let [row] = await m.listAll();
    expect(row!.tree.nodeId).toBe('try-one');
    expect(row!.dirty).toBe(1);
    expect(row!.ahead).toBe(0);
    g(t.path, 'add', '-A');
    g(t.path, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--no-verify', '-m', 'work');
    [row] = await m.listAll();
    expect(row).toMatchObject({ dirty: 0, ahead: 1 });
    // The primary checkout is never listed and never changed.
    expect(g(s.root, 'status', '--porcelain').trim()).toBe('');
    expect(existsSync(join(s.root, 'new.txt'))).toBe(false);
  });

  it('rejects bad names and duplicates', async () => {
    const s = setup();
    const m = mgr(s);
    await expect(m.createManual('../evil')).rejects.toThrow();
    await expect(m.createManual('Bad Name')).rejects.toThrow();
    await m.createManual('dup');
    await expect(m.createManual('dup')).rejects.toThrow();
  });

  it('removeOne deletes the folder, keeps the branch unless asked, and leaves the checkout alone', async () => {
    const s = setup();
    const m = mgr(s);
    const t = await m.createManual('keep');
    expect(await m.removeOne({ missionId: 'manual', nodeId: 'keep' }, { deleteBranch: false })).toEqual({ removed: true, branchDeleted: false });
    expect(existsSync(t.path)).toBe(false);
    expect(g(s.root, 'branch', '--list', 'orbyte/manual/keep').trim()).toContain('orbyte/manual/keep');
    const u = await m.createManual('gone');
    writeFileSync(join(u.path, 'dirty.txt'), 'lost');
    expect(await m.removeOne({ missionId: 'manual', nodeId: 'gone' }, { deleteBranch: true })).toEqual({ removed: true, branchDeleted: true });
    expect(g(s.root, 'branch', '--list', 'orbyte/manual/gone').trim()).toBe('');
    expect(readFileSync(join(s.root, 'a.txt'), 'utf8')).toBe('one\n');
    expect(g(s.root, 'branch', '--show-current').trim()).toBe('main');
    expect(g(s.root, 'worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1);
  });

  it('refuses unknown, malformed and foreign worktrees (a worktree outside the managed folder is never listed)', async () => {
    const s = setup();
    const m = mgr(s);
    await expect(m.removeOne({ missionId: 'manual', nodeId: 'nope' }, { deleteBranch: false })).rejects.toThrow(/No such managed worktree/);
    await expect(m.removeOne({ missionId: '..', nodeId: 'x' }, { deleteBranch: false })).rejects.toThrow(/Invalid/);
    const foreign = join(mkdtempSync(join(tmpdir(), 'orbyte-wtm-foreign-')), 'mine');
    g(s.root, 'worktree', 'add', '-q', '-b', 'users-own', foreign);
    expect(await m.listAll()).toEqual([]);
    await expect(m.removeOne({ missionId: 'mine', nodeId: 'x' }, { deleteBranch: true })).rejects.toThrow();
    expect(existsSync(foreign)).toBe(true);
    expect(g(s.root, 'branch', '--list', 'users-own').trim()).toContain('users-own');
  });

  it('refuses a locked worktree', async () => {
    const s = setup();
    const m = mgr(s);
    const t = await m.createManual('locked');
    g(s.root, 'worktree', 'lock', t.path);
    await expect(m.removeOne({ missionId: 'manual', nodeId: 'locked' }, { deleteBranch: false })).rejects.toThrow(/locked/);
    expect(existsSync(t.path)).toBe(true);
  });

  it('does not delete a branch the manager did not name (branch switched by the user)', async () => {
    const s = setup();
    const m = mgr(s);
    const t = await m.createManual('moved');
    g(t.path, 'switch', '-q', '-c', 'user-branch');
    expect(await m.removeOne({ missionId: 'manual', nodeId: 'moved' }, { deleteBranch: true })).toEqual({ removed: true, branchDeleted: false });
    expect(g(s.root, 'branch', '--list', 'user-branch').trim()).toContain('user-branch');
  });
});

describe('mission service worktree actions', () => {
  const svc = (s: ReturnType<typeof setup>, answers: boolean[], asked: string[] = []) =>
    createMissionService({
      workspace: () => ({ root: s.root }) as never,
      baseDir: s.baseDir,
      runnerFor: () => ({}) as never,
      openWorktree: async () => ({}) as never,
      taskStatus: () => 'completed',
      confirm: async () => true,
      confirmAction: async ({ title }) => {
        asked.push(title);
        return answers.shift() ?? false;
      },
    });

  it('lists manual and orphan worktrees; the renderer view carries no paths', async () => {
    const s = setup();
    await mgr(s).create('m1234abcd', 'step');
    const v = svc(s, []);
    await v.createWorktree('hand');
    const list = await v.worktrees();
    expect(list.map((x) => `${x.missionId}/${x.nodeId}:${x.state}`).sort()).toEqual(['m1234abcd/step:orphan', 'manual/hand:manual']);
    expect(JSON.stringify(list)).not.toContain('orbyte-wtm-base');
  });

  it('declining the first confirmation removes nothing', async () => {
    const s = setup();
    const v = svc(s, [false]);
    await v.createWorktree('stay');
    expect(await v.removeWorktree('manual', 'stay', true)).toEqual({ removed: false, branchDeleted: false });
    expect((await v.worktrees()).length).toBe(1);
  });

  it('branch deletion needs its own yes: declining it keeps the branch', async () => {
    const s = setup();
    const asked: string[] = [];
    const v = svc(s, [true, false], asked);
    await v.createWorktree('half');
    expect(await v.removeWorktree('manual', 'half', true)).toEqual({ removed: true, branchDeleted: false });
    expect(asked).toEqual(['Remove this worktree?', 'Also delete the branch?']);
    expect(g(s.root, 'branch', '--list', 'orbyte/manual/half').trim()).toContain('half');
    expect(await v.worktrees()).toEqual([]);
  });

  it('removing without asking for the branch asks only once', async () => {
    const s = setup();
    const asked: string[] = [];
    const v = svc(s, [true], asked);
    await v.createWorktree('once');
    expect(await v.removeWorktree('manual', 'once', false)).toEqual({ removed: true, branchDeleted: false });
    expect(asked).toHaveLength(1);
  });
});
