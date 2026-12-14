// Git status, diff, stage, unstage, commit (blueprint Phase 2 and the SCM view) plus branches, fetch, pull, push, discard, amend and undo (G1).
// No force push, no merge or rebase: pull is fast-forward only. Credentials are never handled here (G3 adds an env-only helper).
// Commit and network operations run with hooks disabled: repo hooks are untrusted code and an approval does not authorize them. Absolute git binary, argv only, no pager, no external tools.
// Residual risk (documented in SECURITY.md): a repo's own .git/config can still define clean/smudge filters that
// git runs during status. Orbyte disables fsmonitor, ext-diff and textconv, which are the common code-exec paths.
import type { GitBlame, GitBranch, GitCommit, GitCommitDetail, GitDiff, GitGraphCommit, GitInfo, GitStash, GitStatus } from '../shared/schemas/workspace';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppError } from './errors';
import { splitRelative } from './fs-policy';
import { run, which, type RunResult } from './process';

export const MAX_DIFF_CHARS = 2 * 1024 * 1024;
const MAX_STATUS_FILES = 5000;
const NETWORK_TIMEOUT_MS = 120_000;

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
const NOHOOK = ['-c', `core.hooksPath=${NO_HOOKS}`];

function vet(paths: string[]): string[] {
  return paths.map((p) => {
    splitRelative(p);
    if (p === '') throw new AppError('PATH_REJECTED', 'Path rejected: empty');
    return `:(literal)${p}`;
  });
}

/** `git blame --porcelain` output for one line. Pure. */
export function parseBlame(out: string): GitBlame | null {
  const lines = out.split(/\r?\n/);
  const hash = /^([0-9a-f]{40}) /.exec(lines[0] ?? '')?.[1];
  if (!hash) return null;
  const field = (k: string) => lines.find((l) => l.startsWith(`${k} `))?.slice(k.length + 1) ?? '';
  const time = Number(field('author-time'));
  const uncommitted = /^0+$/.test(hash);
  return {
    hash,
    short: hash.slice(0, 7),
    author: uncommitted ? 'You' : field('author').slice(0, 100),
    date: Number.isFinite(time) && time > 0 ? new Date(time * 1000).toISOString() : '',
    summary: uncommitted ? 'Not committed yet' : field('summary').slice(0, 300),
    uncommitted,
  };
}

/** `git log --all --format=%H%x1f%P%x1f%an%x1f%aI%x1f%D%x1f%s%x1e` output. Pure. */
export function parseGraphLog(out: string): GitGraphCommit[] {
  return out
    .split('\x1e')
    .map((x) => x.trim())
    .filter(Boolean)
    .map((rec) => {
      const [hash = '', parents = '', author = '', date = '', refs = '', subject = ''] = rec.split('\x1f');
      return {
        hash,
        short: hash.slice(0, 7),
        parents: parents.split(' ').filter(Boolean),
        author: author.slice(0, 100),
        date,
        refs: refs.split(', ').map((r) => r.replace(/^HEAD -> /, 'HEAD → ').trim()).filter(Boolean).slice(0, 20),
        subject: subject.slice(0, 300),
      };
    })
    .filter((c) => /^[0-9a-f]{40}$/.test(c.hash));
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

export interface PreflightWarning {
  kind: 'node_modules' | 'env' | 'key' | 'large';
  path: string;
}
const MAX_PUBLISH_FILE = 100 * 1024 * 1024;
/** Pure: classify tracked paths. Size checks are done by the caller. */
export function preflightKind(p: string): PreflightWarning['kind'] | null {
  const parts = p.split('/');
  const base = parts[parts.length - 1]!.toLowerCase();
  if (parts.slice(0, -1).includes('node_modules')) return 'node_modules';
  if (base === '.env' || (base.startsWith('.env.') && !/\.(example|sample|template)$/.test(base))) return 'env';
  if (/\.(key|pem|p12|pfx)$/.test(base) || base === 'id_rsa' || base === 'id_ed25519') return 'key';
  return null;
}

/** Credential helper that reads the token from the child env only; nothing is written to argv-visible config values, URLs or .git/config. */
export const TOKEN_ENV = 'ORBYTE_GIT_TOKEN';
export const TOKEN_HELPER = [
  '-c', 'credential.helper=',
  '-c', 'credential.useHttpPath=true',
  '-c', `credential.https://github.com.helper=!f() { echo username=x-access-token; echo password=$${TOKEN_ENV}; }; f`,
];

export interface Git {
  status(): Promise<GitStatus>;
  diff(rel: string, staged?: boolean): Promise<GitDiff>;
  stage(paths: string[]): Promise<void>;
  unstage(paths: string[]): Promise<void>;
  commit(message: string): Promise<void>;
  info(): Promise<GitInfo>;
  branches(): Promise<GitBranch[]>;
  checkout(name: string): Promise<void>;
  createBranch(name: string): Promise<void>;
  fetch(): Promise<string>;
  /** Fast-forward only: a diverged branch is reported, never merged or rebased for the user. */
  pull(): Promise<string>;
  /** Plain push (sets the upstream on first push). Never forced. A token (GitHub) is passed to git only through the child env. */
  push(token?: string): Promise<string>;
  remotes(): Promise<{ name: string; url: string }[]>;
  /** Adds a remote; refuses to overwrite an existing one. */
  addRemote(name: string, url: string): Promise<void>;
  /** Tracked files that should not be published (secrets, dependencies, huge files). */
  preflight(): Promise<PreflightWarning[]>;
  /** Restores tracked paths from the index and returns the untracked ones, which the caller moves to the OS trash. */
  discard(paths: string[]): Promise<{ restored: number; untracked: string[] }>;
  amend(message?: string): Promise<void>;
  undoLastCommit(): Promise<void>;
  /** G4: newest-first history (capped), one commit's message and patch, stash list/push/pop/drop, conflict resolution. */
  log(limit?: number): Promise<GitCommit[]>;
  show(hash: string): Promise<GitCommitDetail>;
  /** GitLens: who last changed one line of a file (null when untracked or not committed yet). */
  blame(rel: string, line: number): Promise<GitBlame | null>;
  /** Git Graph: commits across all branches with parents and ref names, newest first (capped). */
  graph(limit?: number): Promise<GitGraphCommit[]>;
  stashList(): Promise<GitStash[]>;
  stashPush(message?: string): Promise<string>;
  stashPop(index: number): Promise<string>;
  stashDrop(index: number): Promise<void>;
  resolveConflict(path: string, side: 'ours' | 'theirs'): Promise<void>;
}

/** Drops any user:password@ from a remote URL so credentials never reach the renderer or logs. */
export function stripUrlCredentials(url: string): string {
  return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/i, '$1');
}

/** Pure parser for the `# branch.*` headers of `status --porcelain=v2 --branch`. */
export function parseBranchHeaders(out: string): {
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  hasCommits: boolean;
} {
  let branch: string | null = null;
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  let hasCommits = true;
  let sawAb = false;
  for (const r of out.split('\0')) {
    if (r.startsWith('# branch.oid ')) hasCommits = r.slice('# branch.oid '.length) !== '(initial)';
    else if (r.startsWith('# branch.head ')) {
      const h = r.slice('# branch.head '.length);
      branch = h === '(detached)' ? null : h;
    } else if (r.startsWith('# branch.upstream ')) upstream = r.slice('# branch.upstream '.length);
    else if (r.startsWith('# branch.ab ')) {
      sawAb = true;
      const m = /^\+(\d+) -(\d+)$/.exec(r.slice('# branch.ab '.length));
      if (m) {
        ahead = Number(m[1]);
        behind = Number(m[2]);
      }
    }
  }
  // Git omits branch.ab when the configured upstream no longer exists on the remote ([gone]); treat that as unpublished.
  if (upstream && !sawAb) upstream = null;
  return { branch, upstream, ahead, behind, hasCommits };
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
  const git = (args: string[], maxBuffer?: number, timeoutMs = 15_000, extraEnv?: Record<string, string>): Promise<RunResult> => {
    if (!gitPath) throw new AppError('GIT_UNAVAILABLE', 'Git was not found on PATH');
    return run(gitPath, [...SAFE_CONFIG, '-C', root, ...args], { env: extraEnv ? { ...env, ...extraEnv } : env, timeoutMs, maxBuffer });
  };
  const must = (r: RunResult, fallback: string): RunResult => {
    if (r.code !== 0) throw new AppError('INTERNAL', firstLine(r.stderr || r.stdout, fallback));
    return r;
  };
  async function vetName(name: string): Promise<void> {
    if (name.startsWith('-')) throw new AppError('INTERNAL', 'Invalid branch name');
    must(await git(['check-ref-format', '--branch', name]), 'Invalid branch name');
  }

  async function prefixOrNull(): Promise<string | null> {
    const r = await git(['rev-parse', '--show-prefix']);
    return r.code === 0 ? r.stdout.trim() : null;
  }

  async function headers() {
    const r = await git(['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=no', '--', '.']);
    return parseBranchHeaders(r.code === 0 ? r.stdout : '');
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
      const r = await git([...NOHOOK, 'commit', '--no-verify', '-m', message]);
      if (r.code !== 0) throw new AppError('INTERNAL', firstLine(r.stderr || r.stdout, 'git commit failed'));
    },
    async info() {
      if ((await prefixOrNull()) === null) {
        return { isRepo: false, branch: null, upstream: null, ahead: 0, behind: 0, hasCommits: false, remotes: [] };
      }
      const h = await headers();
      const rr = await git(['remote', '-v']);
      const seen = new Map<string, string>();
      for (const line of rr.code === 0 ? rr.stdout.split('\n') : []) {
        const m = /^(\S+)\s+(\S+)\s+\(fetch\)$/.exec(line.trim());
        if (m) seen.set(m[1]!, stripUrlCredentials(m[2]!));
      }
      return { isRepo: true, ...h, remotes: [...seen].map(([name, url]) => ({ name, url })) };
    },
    async branches() {
      const r = must(await git(['for-each-ref', '--format=%(HEAD)\t%(refname)', 'refs/heads', 'refs/remotes']), 'git branch failed');
      const out: GitBranch[] = [];
      for (const line of r.stdout.split('\n')) {
        const [head, ref] = line.split('\t');
        if (!ref) continue;
        if (ref.startsWith('refs/heads/')) out.push({ name: ref.slice('refs/heads/'.length), current: head === '*', remote: false });
        else if (ref.startsWith('refs/remotes/') && !ref.endsWith('/HEAD')) out.push({ name: ref.slice('refs/remotes/'.length), current: false, remote: true });
      }
      return out.slice(0, 500);
    },
    async checkout(name) {
      await vetName(name);
      must(await git([...NOHOOK, 'switch', '--no-guess', name]), 'git switch failed');
    },
    async createBranch(name) {
      await vetName(name);
      must(await git([...NOHOOK, 'switch', '-c', name]), 'git switch failed');
    },
    async fetch() {
      const r = must(await git([...NOHOOK, 'fetch', '--prune'], undefined, NETWORK_TIMEOUT_MS), 'git fetch failed');
      return firstLine(r.stderr || r.stdout, 'Fetched.');
    },
    async pull() {
      const r = must(await git([...NOHOOK, 'pull', '--ff-only', '--no-rebase'], undefined, NETWORK_TIMEOUT_MS), 'git pull failed');
      return firstLine(r.stdout || r.stderr, 'Up to date.');
    },
    async remotes() {
      const out = must(await git(['remote', '-v']), 'git remote failed').stdout;
      const seen = new Map<string, string>();
      for (const l of out.split('\n')) {
        const m = /^(\S+)\s+(\S+)\s+\(fetch\)$/.exec(l.trim());
        if (m) seen.set(m[1]!, stripUrlCredentials(m[2]!));
      }
      return [...seen].map(([name, url]) => ({ name, url }));
    },
    async addRemote(name, url) {
      if (!/^[A-Za-z0-9._-]{1,50}$/.test(name) || name.startsWith('-')) throw new AppError('VALIDATION', 'Invalid remote name');
      if (!/^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+(\.git)?$/.test(url)) throw new AppError('VALIDATION', 'Only https://github.com/<owner>/<repo> remotes can be added here');
      const have = must(await git(['remote']), 'git remote failed').stdout.split('\n').map((x) => x.trim());
      if (have.includes(name)) throw new AppError('VALIDATION', `Remote "${name}" already exists; it will not be overwritten`);
      must(await git(['remote', 'add', name, url]), 'git remote add failed');
    },
    async preflight() {
      const files = must(await git(['ls-files', '-z'], 32 * 1024 * 1024), 'git ls-files failed').stdout.split('\0').filter(Boolean);
      const out: PreflightWarning[] = [];
      const seenNm = new Set<string>();
      for (const p of files) {
        const k = preflightKind(p);
        if (k === 'node_modules') {
          const top = p.slice(0, p.indexOf('node_modules') + 'node_modules'.length);
          if (!seenNm.has(top)) (seenNm.add(top), out.push({ kind: k, path: top }));
        } else if (k) out.push({ kind: k, path: p });
        if (out.length >= 50) break;
      }
      const { stat } = await import('node:fs/promises');
      for (const p of files.slice(0, 20000)) {
        if (out.length >= 50) break;
        try {
          if ((await stat(join(root, p))).size > MAX_PUBLISH_FILE) out.push({ kind: 'large', path: p });
        } catch {
          /* deleted or unreadable: ignore */
        }
      }
      return out;
    },
    async push(token) {
      const h = await headers();
      if (!h.branch) throw new AppError('INTERNAL', 'Switch to a branch before pushing');
      if (!h.hasCommits) throw new AppError('INTERNAL', 'Commit something before pushing');
      const remotes = must(await git(['remote']), 'git remote failed').stdout.split('\n').map((x) => x.trim()).filter(Boolean);
      if (!remotes.length) throw new AppError('INTERNAL', 'No remote is configured. Add one (or publish to GitHub) first');
      const args = h.upstream ? ['push'] : ['push', '-u', remotes.includes('origin') ? 'origin' : remotes[0]!, h.branch];
      const r = must(
        token ? await git([...NOHOOK, ...TOKEN_HELPER, ...args], undefined, NETWORK_TIMEOUT_MS, { [TOKEN_ENV]: token }) : await git([...NOHOOK, ...args], undefined, NETWORK_TIMEOUT_MS),
        'git push failed',
      );
      return firstLine(r.stderr || r.stdout, 'Pushed.');
    },
    async discard(paths) {
      const tracked = new Set(
        must(await git(['ls-files', '-z', '--', ...vet(paths)]), 'git ls-files failed').stdout.split('\0').filter(Boolean),
      );
      const mine = paths.filter((p) => tracked.has(p));
      if (mine.length) must(await git(['restore', '--worktree', '--', ...vet(mine)]), 'git restore failed');
      return { restored: mine.length, untracked: paths.filter((p) => !tracked.has(p)) };
    },
    async amend(message) {
      must(await git([...NOHOOK, 'commit', '--amend', '--no-verify', ...(message ? ['-m', message] : ['--no-edit'])]), 'git commit --amend failed');
    },
    async log(limit = 50) {
      const n = Math.min(Math.max(Math.trunc(limit) || 50, 1), 200);
      const r = await git(['log', `-n${n}`, '--no-show-signature', '--format=%H%x1f%h%x1f%an%x1f%aI%x1f%s%x1e']);
      if (r.code !== 0) return []; // no commits yet
      return r.stdout
        .split('')
        .map((x) => x.trim())
        .filter(Boolean)
        .map((rec) => {
          const [hash, short, author, date, subject] = rec.split('');
          return { hash: hash!, short: short!, author: author ?? '', date: date ?? '', subject: (subject ?? '').slice(0, 300) };
        });
    },
    async show(hash) {
      if (!/^[0-9a-f]{7,40}$/.test(hash)) throw new AppError('VALIDATION', 'Invalid commit id');
      const r = await git(['show', '--no-color', '--no-ext-diff', '--no-textconv', '--stat', '--patch', '--format=%B', hash, '--'], MAX_DIFF_CHARS * 2);
      if (r.code !== 0 && !r.truncated) throw new AppError('INTERNAL', firstLine(r.stderr, 'git show failed'));
      return { hash, diff: r.stdout.slice(0, MAX_DIFF_CHARS), truncated: r.truncated || r.stdout.length > MAX_DIFF_CHARS };
    },
    async blame(rel, line) {
      splitRelative(rel);
      if (rel === '' || !Number.isInteger(line) || line < 1) throw new AppError('VALIDATION', 'Invalid blame request');
      const r = await git(['blame', '--porcelain', '-L', `${line},${line}`, '--', rel]); // blame takes a plain path (no pathspec magic); rel is vetted above
      if (r.code !== 0) return null;
      return parseBlame(r.stdout);
    },
    async graph(limit = 300) {
      const n = Math.min(Math.max(Math.trunc(limit) || 300, 1), 1000);
      const r = await git(['log', '--all', '--date-order', `-n${n}`, '--no-show-signature', '--format=%H%x1f%P%x1f%an%x1f%aI%x1f%D%x1f%s%x1e']);
      if (r.code !== 0) return [];
      return parseGraphLog(r.stdout);
    },
    async stashList() {
      const r = await git(['stash', 'list', '--format=%gd%x1f%gs%x1e']);
      if (r.code !== 0) return [];
      return r.stdout
        .split('')
        .map((x) => x.trim())
        .filter(Boolean)
        .slice(0, 100)
        .map((rec, i) => ({ index: i, message: (rec.split('')[1] ?? '').slice(0, 300) }));
    },
    async stashPush(message) {
      const r = must(await git([...NOHOOK, 'stash', 'push', '--include-untracked', ...(message ? ['-m', message] : [])]), 'git stash failed');
      return firstLine(r.stdout, 'Stashed.');
    },
    async stashPop(index) {
      if (!Number.isInteger(index) || index < 0 || index > 99) throw new AppError('VALIDATION', 'Invalid stash index');
      const r = must(await git([...NOHOOK, 'stash', 'pop', `stash@{${index}}`]), 'git stash pop failed');
      return firstLine(r.stdout, 'Applied.');
    },
    async stashDrop(index) {
      if (!Number.isInteger(index) || index < 0 || index > 99) throw new AppError('VALIDATION', 'Invalid stash index');
      must(await git(['stash', 'drop', `stash@{${index}}`]), 'git stash drop failed');
    },
    async resolveConflict(path, side) {
      const spec = vet([path])[0]!;
      const un = must(await git(['diff', '--name-only', '--diff-filter=U', '-z']), 'git diff failed').stdout.split(' ');
      if (!un.includes(path)) throw new AppError('VALIDATION', 'That file has no merge conflict');
      must(await git(['checkout', `--${side}`, '--', spec]), 'git checkout failed');
      must(await git(['add', '--', spec]), 'git add failed');
    },
    async undoLastCommit() {
      const r = await git(['reset', '--soft', 'HEAD~1']);
      if (r.code !== 0) {
        // A root commit has no parent: drop HEAD and keep the index so the files stay staged.
        must(await git(['update-ref', '-d', 'HEAD']), 'Nothing to undo');
      }
    },
  };
}

/** G4 clone: https://github.com/<owner>/<repo> only, into a destination that does not exist yet. Hooks off, no submodules, https only. */
export async function cloneRepo(url: string, dest: string, token?: string, gitPath: string | null = which('git')): Promise<void> {
  if (!gitPath) throw new AppError('GIT_UNAVAILABLE', 'Git was not found on PATH');
  if (!/^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+(\.git)?$/.test(url)) throw new AppError('VALIDATION', 'Only https://github.com/<owner>/<repo> can be cloned here');
  const { existsSync } = await import('node:fs');
  if (existsSync(dest)) throw new AppError('VALIDATION', 'The destination folder already exists');
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', LC_ALL: 'C', ...(token ? { [TOKEN_ENV]: token } : {}) };
  const r = await run(gitPath, [...SAFE_CONFIG, ...NOHOOK, '-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always', ...(token ? TOKEN_HELPER : []), 'clone', '--', url, dest], { env, timeoutMs: 600_000 });
  if (r.code !== 0) throw new AppError('INTERNAL', firstLine(r.stderr || r.stdout, 'git clone failed'));
}
