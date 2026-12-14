// The one open workspace. Electron-free: index.ts supplies the native folder picker.
// The renderer never sends an absolute path; the root comes only from the picker (or the dev-only E2E override).
import { basename, join } from 'node:path';
import type { FileContent, GitBranch, GitCommit, GitCommitDetail, GitBlame, GitGraphCommit, GitStash, GitDiff, GitInfo, GitStatus, ListResult, SearchResult, WorkspaceInfo, WriteResult } from '../shared/schemas/workspace';
import { AppError } from './errors';
import { createWorkspacePolicy, openWorkspaceRoot } from './fs-policy';
import { createGit, type Git } from './git';
import type { RetryLog } from './fs-retry';
import type { Handlers } from './ipc/router';
import type { Fetch } from './github/auth';
import { createPull, listIssues, listPulls, originRepo, type CreatePullArgs, type IssueItem, type PullItem } from './github/pulls';
import { publish, publishCheck, type PublishArgs, type PublishCheck } from './github/publish';
import { watchWorkspace, type WorkspaceWatcher } from './watcher';
import { createWorkspace, type Workspace } from './workspace';

export interface GithubDeps {
  login(): string | null;
  token(): Promise<string>;
  fetch: Fetch;
  confirm: (message: string, detail: string) => Promise<boolean>;
}

export interface WorkspaceSession {
  /** Opens the folder chosen by `pick` (null = cancelled, keeps the current workspace). */
  open(pick: () => Promise<string | null>): Promise<WorkspaceInfo>;
  current(): WorkspaceInfo;
  /** Closes the open folder (no folder afterwards). Used when the first project is removed from the Chat sidebar. */
  close(): void;
  /** Absolute root for main-process use (terminal cwd). */
  root(): string | null;
  /** The open workspace for main-process services (patch engine). Never exposed over IPC. */
  workspace(): Workspace | null;
  list(rel: string): Promise<ListResult>;
  read(rel: string): Promise<FileContent>;
  readBinary(rel: string): Promise<{ path: string; base64: string; size: number }>;
  write(rel: string, content: string, expectedHash: string | null): Promise<WriteResult>;
  mkdir(rel: string): Promise<{ ok: true }>;
  rename(from: string, to: string): Promise<{ ok: true }>;
  remove(rel: string): Promise<{ ok: true }>;
  reveal(rel: string): Promise<{ ok: true }>;
  files(): Promise<{ files: string[]; truncated: boolean }>;
  search(query: string, caseSensitive: boolean): Promise<SearchResult>;
  gitStatus(): Promise<GitStatus>;
  gitDiff(rel: string, staged?: boolean): Promise<GitDiff>;
  gitStage(paths: string[]): Promise<{ ok: true }>;
  gitUnstage(paths: string[]): Promise<{ ok: true }>;
  gitCommit(message: string): Promise<{ ok: true }>;
  gitInfo(): Promise<GitInfo>;
  gitBranches(): Promise<{ branches: GitBranch[] }>;
  gitCheckout(name: string): Promise<{ ok: true }>;
  gitCreateBranch(name: string): Promise<{ ok: true }>;
  gitFetch(): Promise<{ ok: true; summary: string }>;
  gitPull(): Promise<{ ok: true; summary: string }>;
  gitPush(): Promise<{ ok: true; summary: string }>;
  githubPublishCheck(): Promise<PublishCheck>;
  githubPublish(a: PublishArgs): Promise<{ ok: true; cancelled: boolean; url: string | null }>;
  githubPulls(page?: number): Promise<{ items: PullItem[]; more: boolean }>;
  githubIssues(page?: number): Promise<{ items: IssueItem[]; more: boolean }>;
  githubCreatePull(a: CreatePullArgs): Promise<{ ok: true; cancelled: boolean; url: string | null }>;
  gitDiscard(paths: string[]): Promise<{ ok: true; discarded: number; cancelled: boolean }>;
  gitAmend(message?: string): Promise<{ ok: true }>;
  gitUndoCommit(): Promise<{ ok: true }>;
  gitLog(limit?: number): Promise<{ commits: GitCommit[] }>;
  gitShow(hash: string): Promise<GitCommitDetail>;
  gitBlame(path: string, line: number): Promise<GitBlame | null>;
  gitGraph(limit?: number): Promise<{ commits: GitGraphCommit[] }>;
  gitStashList(): Promise<{ stashes: GitStash[] }>;
  gitStashPush(message?: string): Promise<{ ok: true; summary: string }>;
  gitStashPop(index: number): Promise<{ ok: true; summary: string }>;
  gitStashDrop(index: number): Promise<{ ok: true; cancelled: boolean }>;
  gitResolveConflict(path: string, side: 'ours' | 'theirs'): Promise<{ ok: true }>;
}

/** IPC handlers for the workspace and git channels; shared by index.ts and the integration tests. */
export function workspaceHandlers(s: WorkspaceSession, pick: () => Promise<string | null>) {
  return {
    'workspace:open': () => s.open(pick),
    'workspace:current': () => s.current(),
    'workspace:list': ({ path }: { path: string }) => s.list(path),
    'workspace:read': ({ path }: { path: string }) => s.read(path),
    'workspace:readBinary': ({ path }: { path: string }) => s.readBinary(path),
    'workspace:write': (r: { path: string; content: string; expectedHash: string | null }) =>
      s.write(r.path, r.content, r.expectedHash),
    'workspace:mkdir': ({ path }: { path: string }) => s.mkdir(path),
    'workspace:rename': ({ from, to }: { from: string; to: string }) => s.rename(from, to),
    'workspace:delete': ({ path }: { path: string }) => s.remove(path),
    'workspace:reveal': ({ path }: { path: string }) => s.reveal(path),
    'workspace:files': () => s.files(),
    'workspace:search': (r: { query: string; caseSensitive?: boolean | undefined }) => s.search(r.query, r.caseSensitive ?? false),
    'git:status': () => s.gitStatus(),
    'git:diff': ({ path, staged }: { path: string; staged?: boolean | undefined }) => s.gitDiff(path, staged ?? false),
    'git:stage': ({ paths }: { paths: string[] }) => s.gitStage(paths),
    'git:unstage': ({ paths }: { paths: string[] }) => s.gitUnstage(paths),
    'git:commit': ({ message }: { message: string }) => s.gitCommit(message),
    'git:info': () => s.gitInfo(),
    'git:branches': () => s.gitBranches(),
    'git:checkout': ({ name }: { name: string }) => s.gitCheckout(name),
    'git:createBranch': ({ name }: { name: string }) => s.gitCreateBranch(name),
    'git:fetch': () => s.gitFetch(),
    'git:pull': () => s.gitPull(),
    'git:push': () => s.gitPush(),
    'github:publishCheck': () => s.githubPublishCheck(),
    'github:publish': (a: PublishArgs) => s.githubPublish(a),
    // The scoped wrapper passes undefined when projectId was the only field.
    'github:pulls': (a: { page?: number | undefined } | undefined) => s.githubPulls(a?.page),
    'github:issues': (a: { page?: number | undefined } | undefined) => s.githubIssues(a?.page),
    'github:createPull': (a: CreatePullArgs) => s.githubCreatePull(a),
    'git:discard': ({ paths }: { paths: string[] }) => s.gitDiscard(paths),
    // The scoped wrapper passes undefined when projectId was the only field, so optional-only requests must tolerate it.
    'git:amend': (a: { message?: string | undefined } | undefined) => s.gitAmend(a?.message),
    'git:undoCommit': () => s.gitUndoCommit(),
    'git:log': (a: { limit?: number | undefined } | undefined) => s.gitLog(a?.limit),
    'git:show': ({ hash }: { hash: string }) => s.gitShow(hash),
    'git:blame': ({ path, line }: { path: string; line: number }) => s.gitBlame(path, line),
    'git:graph': (a: { limit?: number | undefined } | undefined) => s.gitGraph(a?.limit),
    'git:stashList': () => s.gitStashList(),
    'git:stashPush': (a: { message?: string | undefined } | undefined) => s.gitStashPush(a?.message),
    'git:stashPop': ({ index }: { index: number }) => s.gitStashPop(index),
    'git:stashDrop': ({ index }: { index: number }) => s.gitStashDrop(index),
    'git:resolveConflict': ({ path, side }: { path: string; side: 'ours' | 'theirs' }) => s.gitResolveConflict(path, side),
  } satisfies Partial<Handlers>;
}

/** `trash` moves an absolute path to the OS trash; index.ts passes shell.trashItem. */
export function createWorkspaceSession(
  log?: RetryLog,
  trash?: (abs: string) => Promise<void>,
  /** Called (debounced) when files under the open root change on disk. */
  onChanged?: () => void,
  /** Shows an absolute path in the OS file manager; index.ts passes shell.showItemInFolder. */
  reveal?: (abs: string) => void,
  /** Native yes/no confirmation shown by main (diff approval never authorizes discards); absent means "no". */
  confirm?: (message: string, detail: string) => Promise<boolean>,
  /** GitHub account access for push and publish (G3); absent means those features are unavailable. */
  gh?: GithubDeps,
): WorkspaceSession {
  let ws: Workspace | null = null;
  let watcher: WorkspaceWatcher | null = null;
  let git: Git | null = null;
  const need = () => {
    if (!ws || !git) throw new AppError('NO_WORKSPACE', 'No folder is open');
    return { ws, git };
  };
  const info = (): WorkspaceInfo => (ws ? { name: basename(ws.root) || ws.root, root: ws.root } : null);

  return {
    async open(pick) {
      const dir = await pick();
      if (dir === null) return info();
      const root = await openWorkspaceRoot(dir);
      ws = createWorkspace(createWorkspacePolicy(root), { log, trash, reveal });
      git = createGit(root);
      watcher?.close();
      watcher = onChanged ? watchWorkspace(root, onChanged) : null;
      return info();
    },
    current: info,
    close() {
      watcher?.close();
      watcher = null;
      ws = null;
      git = null;
    },
    root: () => ws?.root ?? null,
    workspace: () => ws,
    list: (rel) => need().ws.list(rel),
    read: (rel) => need().ws.read(rel),
    readBinary: (rel) => need().ws.readBinary(rel),
    write: (rel, content, hash) => need().ws.write(rel, content, hash),
    mkdir: async (rel) => (await need().ws.mkdir(rel), { ok: true as const }),
    rename: async (from, to) => (await need().ws.rename(from, to), { ok: true as const }),
    remove: async (rel) => (await need().ws.remove(rel), { ok: true as const }),
    reveal: async (rel) => (await need().ws.reveal(rel), { ok: true as const }),
    files: () => need().ws.files(),
    search: (q, cs) => need().ws.search(q, cs),
    gitStatus: () => need().git.status(),
    gitDiff: (rel, staged) => need().git.diff(rel, staged),
    gitStage: async (p) => (await need().git.stage(p), { ok: true as const }),
    gitUnstage: async (p) => (await need().git.unstage(p), { ok: true as const }),
    gitCommit: async (m) => (await need().git.commit(m), { ok: true as const }),
    gitInfo: () => need().git.info(),
    gitBranches: async () => ({ branches: await need().git.branches() }),
    gitCheckout: async (n) => (await need().git.checkout(n), { ok: true as const }),
    gitCreateBranch: async (n) => (await need().git.createBranch(n), { ok: true as const }),
    gitFetch: async () => ({ ok: true as const, summary: await need().git.fetch() }),
    gitPull: async () => ({ ok: true as const, summary: await need().git.pull() }),
    async gitPush() {
      const g = need().git;
      const onGithub = (await g.remotes()).some((r) => /^https:\/\/github\.com\//i.test(r.url));
      const token = onGithub && gh?.login() ? await gh.token() : undefined;
      return { ok: true as const, summary: await g.push(token) };
    },
    async githubPublishCheck() {
      const { ws: w, git: g } = need();
      return publishCheck(g, gh?.login() ?? null, basename(w.root) || 'project');
    },
    async githubPublish(a) {
      const g = need().git;
      if (!gh || !gh.login()) throw new AppError('PERMISSION_DENIED', 'Sign in to GitHub in Settings first');
      return publish({ git: g, fetch: gh.fetch, token: gh.token, confirm: gh.confirm }, a);
    },
    async githubPulls(page) {
      const g = need().git;
      if (!gh || !gh.login()) throw new AppError('PERMISSION_DENIED', 'Sign in to GitHub in Settings first');
      return listPulls(gh.fetch, await gh.token(), await originRepo(g), page);
    },
    async githubIssues(page) {
      const g = need().git;
      if (!gh || !gh.login()) throw new AppError('PERMISSION_DENIED', 'Sign in to GitHub in Settings first');
      return listIssues(gh.fetch, await gh.token(), await originRepo(g), page);
    },
    async githubCreatePull(a) {
      const g = need().git;
      if (!gh || !gh.login()) throw new AppError('PERMISSION_DENIED', 'Sign in to GitHub in Settings first');
      return createPull({ git: g, fetch: gh.fetch, token: gh.token, confirm: gh.confirm }, a);
    },
    async gitDiscard(paths) {
      const { ws: w, git: g } = need();
      const shown = paths.slice(0, 5).join('\n') + (paths.length > 5 ? `\n...and ${paths.length - 5} more` : '');
      const yes = confirm ? await confirm(`Discard changes to ${paths.length} file(s)?`, `${shown}\n\nTracked files return to their last staged or committed state and this cannot be undone. Untracked files go to the trash.`) : false;
      if (!yes) return { ok: true as const, discarded: 0, cancelled: true };
      const r = await g.discard(paths);
      for (const rel of r.untracked) {
        if (trash) await trash(join(w.root, ...rel.split('/')));
      }
      return { ok: true as const, discarded: r.restored + (trash ? r.untracked.length : 0), cancelled: false };
    },
    gitAmend: async (m) => (await need().git.amend(m), { ok: true as const }),
    gitUndoCommit: async () => (await need().git.undoLastCommit(), { ok: true as const }),
    gitLog: async (limit) => ({ commits: await need().git.log(limit) }),
    gitShow: async (hash) => need().git.show(hash),
    gitBlame: async (path, line) => need().git.blame(path, line),
    gitGraph: async (limit) => ({ commits: await need().git.graph(limit) }),
    gitStashList: async () => ({ stashes: await need().git.stashList() }),
    gitStashPush: async (m) => ({ ok: true as const, summary: await need().git.stashPush(m) }),
    gitStashPop: async (i) => ({ ok: true as const, summary: await need().git.stashPop(i) }),
    async gitStashDrop(i) {
      const yes = confirm ? await confirm(`Delete stash entry ${i}?`, 'The stashed changes are removed and this cannot be undone.') : false;
      if (!yes) return { ok: true as const, cancelled: true };
      await need().git.stashDrop(i);
      return { ok: true as const, cancelled: false };
    },
    gitResolveConflict: async (p, side) => (await need().git.resolveConflict(p, side), { ok: true as const }),
  };
}
