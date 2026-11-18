// Phase 9: git worktrees for mission workers. A worktree isolates CHANGES for review; it is not a security sandbox
// (a worker can still use absolute paths, network and subprocesses). Worktrees live outside the primary checkout.
// Hooks are disabled for git operations here: repo hooks are untrusted code.
import { mkdir, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { AppError } from '../errors';
import { run, which } from '../process';
import { pathsOverlap } from './dag';

const NO_HOOKS = join(tmpdir(), 'orbyte-no-git-hooks');
const SAFE = ['--no-pager', '-c', 'core.fsmonitor=false', '-c', 'core.quotepath=off', '-c', 'diff.external=', '-c', `core.hooksPath=${NO_HOOKS}`, '-c', 'color.ui=false'];
const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

export interface Preflight {
  isRepo: boolean;
  hasCommit: boolean;
  /** Dirty or untracked files in the primary checkout. A worktree starts from HEAD, so these are NOT in the worker's copy. */
  primaryDirty: string[];
}

export interface WorkerTree {
  missionId: string;
  nodeId: string;
  path: string;
  branch: string;
  baseSha: string;
}

/** A worktree under the managed folder, as git reports it plus a few counts. Never includes the primary checkout. */
export interface ManagedTree {
  tree: WorkerTree;
  head: string;
  dirty: number;
  ahead: number;
  locked: boolean;
  prunable: boolean;
}

export const MANUAL_MISSION = 'manual';

export interface WorktreeManager {
  /** Every worktree under the managed folder (not the primary checkout), with dirty and ahead counts. */
  listAll(): Promise<ManagedTree[]>;
  /** A worktree for a hand-started agent run, on branch orbyte/manual/<name>, from the primary HEAD. */
  createManual(name: string): Promise<WorkerTree>;
  /**
   * Removes one managed worktree after the caller has the user's yes. Never removes the primary checkout or any folder
   * git does not list under the managed base. The branch is deleted only when asked, and only if it is orbyte/<mission>/<node>.
   */
  removeOne(t: { missionId: string; nodeId: string }, opts: { deleteBranch: boolean }): Promise<{ removed: boolean; branchDeleted: boolean }>;
  preflight(): Promise<Preflight>;
  create(missionId: string, nodeId: string): Promise<WorkerTree>;
  /** Paths changed in the worktree relative to its base (committed, staged, unstaged and untracked). */
  changedFiles(t: WorkerTree): Promise<string[]>;
  remove(t: WorkerTree): Promise<void>;
  /** Worktrees of this manager still on disk (after a crash). */
  leftovers(): Promise<WorkerTree[]>;
  /** Unified diff of everything the worker changed against its base (capped). Stages files in the WORKTREE only. */
  diff(t: WorkerTree): Promise<{ patch: string; truncated: boolean }>;
  /** Commits the worker's changes on its own branch. Returns false when there was nothing to commit. */
  commitAll(t: WorkerTree, message: string): Promise<boolean>;
  /**
   * Merges the worker branch into the primary checkout WITHOUT committing, so the user reviews and commits it.
   * Refuses when the primary has local changes to the same files. On conflict the merge is aborted and nothing changes.
   */
  mergeIntoPrimary(t: WorkerTree, changed: readonly string[]): Promise<{ merged: true } | { merged: false; reason: 'dirty' | 'conflict' | 'empty'; files: string[] }>;
}

const DIFF_CAP = 400_000;

export function createWorktreeManager(deps: { repoRoot: string; baseDir: string; gitPath?: string | null }): WorktreeManager {
  const gitPath = deps.gitPath === undefined ? which('git') : deps.gitPath;
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_PAGER: 'cat', LC_ALL: 'C' };
  const git = async (cwd: string, args: string[]) => {
    if (!gitPath) throw new AppError('GIT_UNAVAILABLE', 'Git was not found on PATH');
    return run(gitPath, [...SAFE, '-C', cwd, ...args], { env, timeoutMs: 60_000, maxBuffer: 8 * 1024 * 1024 });
  };
  const must = async (cwd: string, args: string[], what: string) => {
    const r = await git(cwd, args);
    if (r.code !== 0) throw new AppError('INTERNAL', `${what}: ${(r.stderr || r.stdout).trim().split('\n')[0]?.slice(0, 300) ?? 'failed'}`);
    return r.stdout;
  };

  const underBase = (p: string) => {
    const rel = relative(resolve(deps.baseDir), resolve(p));
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
  };
  const dirOf = (m: string, n: string) => join(deps.baseDir, m, n);
  const branchOf = (m: string, n: string) => `orbyte/${m}/${n}`;

  return {
    async preflight() {
      const top = await git(deps.repoRoot, ['rev-parse', '--show-toplevel']);
      if (top.code !== 0) return { isRepo: false, hasCommit: false, primaryDirty: [] };
      const head = await git(deps.repoRoot, ['rev-parse', '--verify', 'HEAD']);
      const st = await git(deps.repoRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
      const primaryDirty = st.stdout.split('\0').filter(Boolean).map((l) => l.slice(3)).slice(0, 200);
      return { isRepo: true, hasCommit: head.code === 0, primaryDirty };
    },

    async create(missionId, nodeId) {
      if (!ID.test(missionId) || !ID.test(nodeId)) throw new AppError('VALIDATION', 'Invalid mission or node id');
      const pf = await this.preflight();
      if (!pf.isRepo) throw new AppError('VALIDATION', 'Missions need a git repository.');
      if (!pf.hasCommit) throw new AppError('VALIDATION', 'Missions need at least one commit.');
      // The worktree must not live inside the primary checkout.
      const repoReal = await realpath(deps.repoRoot);
      await mkdir(deps.baseDir, { recursive: true });
      const baseReal = await realpath(deps.baseDir);
      const inside = relative(repoReal, baseReal);
      if (inside === '' || (!inside.startsWith('..') && !isAbsolute(inside))) throw new AppError('VALIDATION', 'The worktree folder must be outside the project.');
      const path = dirOf(missionId, nodeId);
      const branch = branchOf(missionId, nodeId);
      await mkdir(join(deps.baseDir, missionId), { recursive: true });
      const baseSha = (await must(deps.repoRoot, ['rev-parse', 'HEAD'], 'rev-parse')).trim();
      await must(deps.repoRoot, ['worktree', 'add', '-b', branch, path, baseSha], 'worktree add');
      return { missionId, nodeId, path, branch, baseSha };
    },

    async changedFiles(t) {
      if (!underBase(t.path)) throw new AppError('PATH_REJECTED', 'Not a mission worktree');
      const out = new Set<string>();
      const committed = await must(t.path, ['diff', '--name-only', '-z', t.baseSha, 'HEAD'], 'diff');
      for (const f of committed.split('\0').filter(Boolean)) out.add(f);
      const st = await must(t.path, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], 'status');
      const recs = st.split('\0').filter(Boolean);
      for (let i = 0; i < recs.length; i++) {
        const r = recs[i]!;
        out.add(r.slice(3));
        if (r[0] === 'R' || r[0] === 'C') i++; // the original path is its own record
      }
      return [...out].sort();
    },

    async remove(t) {
      if (!underBase(t.path)) throw new AppError('PATH_REJECTED', 'Refusing to remove a folder outside the mission area');
      await git(deps.repoRoot, ['worktree', 'remove', '--force', t.path]);
      await git(deps.repoRoot, ['worktree', 'prune']);
      await git(deps.repoRoot, ['branch', '-D', t.branch]);
    },

    async diff(t) {
      if (!underBase(t.path)) throw new AppError('PATH_REJECTED', 'Not a mission worktree');
      await must(t.path, ['add', '-A'], 'stage');
      const out = await must(t.path, ['diff', '--cached', '--no-ext-diff', '--no-textconv', t.baseSha], 'diff');
      return out.length > DIFF_CAP ? { patch: out.slice(0, DIFF_CAP), truncated: true } : { patch: out, truncated: false };
    },

    async commitAll(t, message) {
      if (!underBase(t.path)) throw new AppError('PATH_REJECTED', 'Not a mission worktree');
      await must(t.path, ['add', '-A'], 'stage');
      const dirty = (await must(t.path, ['status', '--porcelain=v1'], 'status')).trim();
      if (!dirty) return false;
      await must(t.path, ['-c', 'user.name=Orbyte mission', '-c', 'user.email=mission@orbyte.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '--no-verify', '-m', message], 'commit');
      return true;
    },

    async mergeIntoPrimary(t, changed) {
      if (!underBase(t.path)) throw new AppError('PATH_REJECTED', 'Not a mission worktree');
      const pf = await this.preflight();
      const touched = new Set(changed);
      const dirty = pf.primaryDirty.filter((f) => touched.has(f));
      if (dirty.length) return { merged: false, reason: 'dirty', files: dirty };
      const r = await git(deps.repoRoot, ['merge', '--no-ff', '--no-commit', '--no-verify', t.branch]);
      if (r.code === 0) {
        // A clean merge that stages nothing (branch already contained, or the worker's edits never reached the branch) must not report success.
        const staged = (await git(deps.repoRoot, ['diff', '--cached', '--name-only', 'HEAD'])).stdout.trim();
        if (!staged) {
          await git(deps.repoRoot, ['merge', '--abort']);
          return { merged: false, reason: 'empty', files: [] };
        }
        return { merged: true };
      }
      const u = await git(deps.repoRoot, ['diff', '--name-only', '--diff-filter=U']);
      const files = u.stdout.split(String.fromCharCode(10)).map((x) => x.trim()).filter(Boolean);
      await git(deps.repoRoot, ['merge', '--abort']);
      return { merged: false, reason: 'conflict', files };
    },

    async listAll() {
      const r = await git(deps.repoRoot, ['worktree', 'list', '--porcelain', '-z']);
      if (r.code !== 0) return [];
      const primary = (await git(deps.repoRoot, ['rev-parse', 'HEAD'])).stdout.trim();
      const out: ManagedTree[] = [];
      // -z: records are NUL-terminated, blocks are separated by an empty record.
      for (const block of r.stdout.split('  ')) {
        const f = block.split(' ').filter(Boolean);
        const p = f.find((x) => x.startsWith('worktree '))?.slice(9);
        if (!p || !underBase(p)) continue;
        const parts = relative(resolve(deps.baseDir), resolve(p)).split(sep);
        if (parts.length !== 2 || !ID.test(parts[0]!) || !ID.test(parts[1]!)) continue;
        const head = f.find((x) => x.startsWith('HEAD '))?.slice(5) ?? '';
        const branch = f.find((x) => x.startsWith('branch '))?.slice(7).replace(/^refs\/heads\//, '') ?? branchOf(parts[0]!, parts[1]!);
        const prunable = f.some((x) => x === 'prunable' || x.startsWith('prunable '));
        const locked = f.some((x) => x === 'locked' || x.startsWith('locked '));
        let dirty = 0;
        let ahead = 0;
        if (!prunable) {
          const st = await git(resolve(p), ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
          dirty = st.code === 0 ? st.stdout.split(' ').filter(Boolean).length : 0;
          const a = primary ? await git(resolve(p), ['rev-list', '--count', 'HEAD', `^${primary}`]) : null;
          ahead = a && a.code === 0 ? Number(a.stdout.trim()) || 0 : 0;
        }
        out.push({ tree: { missionId: parts[0]!, nodeId: parts[1]!, path: resolve(p), branch, baseSha: head }, head, dirty, ahead, locked, prunable });
      }
      return out.sort((a, b) => a.tree.path.localeCompare(b.tree.path));
    },

    async createManual(name) {
      return this.create(MANUAL_MISSION, name);
    },

    async removeOne(t, opts) {
      if (!ID.test(t.missionId) || !ID.test(t.nodeId)) throw new AppError('VALIDATION', 'Invalid worktree name');
      // Resolve from git's own list: the caller names a worktree, it never supplies a path.
      const hit = (await this.listAll()).find((x) => x.tree.missionId === t.missionId && x.tree.nodeId === t.nodeId);
      if (!hit) throw new AppError('NOT_FOUND', 'No such managed worktree');
      if (hit.locked) throw new AppError('VALIDATION', 'This worktree is locked in git. Unlock it yourself first.');
      const repoReal = await realpath(deps.repoRoot);
      if (resolve(hit.tree.path).toLowerCase() === resolve(repoReal).toLowerCase() || !underBase(hit.tree.path)) throw new AppError('PATH_REJECTED', 'Refusing to remove a folder outside the mission area');
      const rm = await git(deps.repoRoot, ['worktree', 'remove', '--force', hit.tree.path]);
      if (rm.code !== 0) throw new AppError('INTERNAL', `worktree remove: ${(rm.stderr || rm.stdout).trim().split(String.fromCharCode(10))[0]?.slice(0, 300) ?? 'failed'}`);
      await git(deps.repoRoot, ['worktree', 'prune']);
      let branchDeleted = false;
      if (opts.deleteBranch && hit.tree.branch === branchOf(t.missionId, t.nodeId)) {
        branchDeleted = (await git(deps.repoRoot, ['branch', '-D', hit.tree.branch])).code === 0;
      }
      return { removed: true, branchDeleted };
    },

    async leftovers() {
      const r = await git(deps.repoRoot, ['worktree', 'list', '--porcelain']);
      if (r.code !== 0) return [];
      const out: WorkerTree[] = [];
      for (const block of r.stdout.split('\n\n')) {
        const p = /^worktree (.+)$/m.exec(block)?.[1];
        const sha = /^HEAD (.+)$/m.exec(block)?.[1] ?? '';
        if (!p || !underBase(p)) continue;
        const parts = relative(resolve(deps.baseDir), resolve(p)).split(sep);
        if (parts.length !== 2) continue;
        out.push({ missionId: parts[0]!, nodeId: parts[1]!, path: resolve(p), branch: branchOf(parts[0]!, parts[1]!), baseSha: sha });
      }
      return out;
    },
  };
}

const RESERVED = /^\.orbyte\/context(\/|$)/i;

/** Changed files that fall outside every owned path (an empty ownership list means the node may change nothing). */
export function ownershipViolations(changed: readonly string[], owned: readonly string[]): string[] {
  // Project memory is never a worker's to change, even if the plan lists it as owned (OUC-5).
  return changed.filter((f) => RESERVED.test(f.replaceAll('\\', '/')) || !owned.some((o) => pathsOverlap(o, f)));
}
