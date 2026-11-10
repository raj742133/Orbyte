// Git status and diff (blueprint Phase 2) plus stage, unstage and commit (SCM view). No push, pull, checkout or discard.
// Commit runs with hooks disabled: repo hooks are untrusted code and a commit approval does not authorize them. Absolute git binary, argv only, no pager, no external tools.
// Residual risk (documented in SECURITY.md): a repo's own .git/config can still define clean/smudge filters that
// git runs during status. Orbyte disables fsmonitor, ext-diff and textconv, which are the common code-exec paths.
import type { GitDiff, GitStatus } from '../shared/schemas/workspace';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppError } from './errors';
import { splitRelative } from './fs-policy';
import { run, which, type RunResult } from './process';

export const MAX_DIFF_CHARS = 2 * 1024 * 1024;
const MAX_STATUS_FILES = 5000;

const SAFE_CONFIG = [
  '--no-pager',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.quotepath=off',
  '-c', 'diff.external=',
  '-c', 'core.pager=cat',
  '-c', 'color.ui=false',
];

/** A path that does not exist, so git finds no hooks to run. */
const NO_HOOKS = join(tmpdir(), 'orbyte-no-git-hooks');

function vet(paths: string[]): string[] {
  return paths.map((p) => {
    splitRelative(p);
    if (p === '') throw new AppError('PATH_REJECTED', 'Path rejected: empty');
    return `:(literal)${p}`;
  });
}

function firstLine(text: string, fallback: string): string {
  return (
    text
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean)
      ?.slice(0, 300) ?? fallback
  );
}

export interface Git {
  status(): Promise<GitStatus>;
  diff(rel: string, staged?: boolean): Promise<GitDiff>;
  stage(paths: string[]): Promise<void>;
  unstage(paths: string[]): Promise<void>;
  commit(message: string): Promise<void>;
}

export function parsePorcelainV2(out: string, prefix: string): GitStatus {
  const recs = out.split('\0');
  let branch: string | null = null;
  const files: GitStatus['files'] = [];
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i]!;
    if (!r) continue;
    if (r.startsWith('# branch.head ')) {
      const head = r.slice('# branch.head '.length);
      branch = head === '(detached)' ? null : head;
      continue;
    }
    let path: string | null = null;
    let xy = '';
    if (r.startsWith('1 ')) {
      const f = r.split(' ');
      xy = f[1]!;
      path = f.slice(8).join(' ');
    } else if (r.startsWith('2 ')) {
      const f = r.split(' ');
      xy = f[1]!;
      path = f.slice(9).join(' ');
      i++; // the original path follows as its own NUL record
    } else if (r.startsWith('u ')) {
      const f = r.split(' ');
      xy = f[1]!;
      path = f.slice(10).join(' ');
    } else if (r.startsWith('? ')) {
      xy = '??';
      path = r.slice(2);
    }
    if (path === null || !path.startsWith(prefix)) continue;
    files.push({ path: path.slice(prefix.length), index: xy[0]!, worktree: xy[1]! });
    if (files.length >= MAX_STATUS_FILES) break;
  }
  return { isRepo: true, branch, files };
}

export function createGit(root: string, gitPath: string | null = which('git')): Git {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_PAGER: 'cat', LC_ALL: 'C' };
  const git = (args: string[], maxBuffer?: number): Promise<RunResult> => {
    if (!gitPath) throw new AppError('GIT_UNAVAILABLE', 'Git was not found on PATH');
    return run(gitPath, [...SAFE_CONFIG, '-C', root, ...args], { env, timeoutMs: 15_000, maxBuffer });
  };

  async function prefixOrNull(): Promise<string | null> {
    const r = await git(['rev-parse', '--show-prefix']);
    return r.code === 0 ? r.stdout.trim() : null;
  }

  return {
    async status() {
      const prefix = await prefixOrNull();
      if (prefix === null) return { isRepo: false, branch: null, files: [] };
      const r = await git(['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all', '--', '.']);
      if (r.code !== 0) throw new AppError('INTERNAL', 'git status failed');
      return parsePorcelainV2(r.stdout, prefix);
    },
    async diff(rel, staged = false) {
      splitRelative(rel); // same vetting as file paths; rejects '..', absolute, ADS, devices
      if (rel === '') throw new AppError('PATH_REJECTED', 'Path rejected: empty');
      const r = await git(['diff', ...(staged ? ['--cached'] : []), '--no-color', '--no-ext-diff', '--no-textconv', '--', `:(literal)${rel}`], MAX_DIFF_CHARS * 2);
      if (r.code !== 0 && !r.truncated) throw new AppError('INTERNAL', 'git diff failed');
      const truncated = r.truncated || r.stdout.length > MAX_DIFF_CHARS;
      return { path: rel, diff: r.stdout.slice(0, MAX_DIFF_CHARS), truncated };
    },
    async stage(paths) {
      const r = await git(['add', '--', ...vet(paths)]);
      if (r.code !== 0) throw new AppError('INTERNAL', firstLine(r.stderr, 'git add failed'));
    },
    async unstage(paths) {
      const specs = vet(paths);
      let r = await git(['restore', '--staged', '--', ...specs]);
      // A repository with no commits has no HEAD to restore from; drop the paths from the index instead.
      if (r.code !== 0) r = await git(['rm', '--cached', '-r', '-q', '--', ...specs]);
      if (r.code !== 0) throw new AppError('INTERNAL', firstLine(r.stderr, 'git unstage failed'));
    },
    async commit(message) {
      const r = await git(['-c', `core.hooksPath=${NO_HOOKS}`, 'commit', '--no-verify', '-m', message]);
      if (r.code !== 0) throw new AppError('INTERNAL', firstLine(r.stderr || r.stdout, 'git commit failed'));
    },
  };
}
