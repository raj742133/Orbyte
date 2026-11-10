// The one open workspace. Electron-free: index.ts supplies the native folder picker.
// The renderer never sends an absolute path; the root comes only from the picker (or the dev-only E2E override).
import { basename } from 'node:path';
import type { FileContent, GitDiff, GitStatus, ListResult, SearchResult, WorkspaceInfo, WriteResult } from '../shared/schemas/workspace';
import { AppError } from './errors';
import { createWorkspacePolicy, openWorkspaceRoot } from './fs-policy';
import { createGit, type Git } from './git';
import type { RetryLog } from './fs-retry';
import type { Handlers } from './ipc/router';
import { watchWorkspace, type WorkspaceWatcher } from './watcher';
import { createWorkspace, type Workspace } from './workspace';

export interface WorkspaceSession {
  /** Opens the folder chosen by `pick` (null = cancelled, keeps the current workspace). */
  open(pick: () => Promise<string | null>): Promise<WorkspaceInfo>;
  current(): WorkspaceInfo;
  /** Absolute root for main-process use (terminal cwd). */
  root(): string | null;
  /** The open workspace for main-process services (patch engine). Never exposed over IPC. */
  workspace(): Workspace | null;
  list(rel: string): Promise<ListResult>;
  read(rel: string): Promise<FileContent>;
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
}

/** IPC handlers for the workspace and git channels; shared by index.ts and the integration tests. */
export function workspaceHandlers(s: WorkspaceSession, pick: () => Promise<string | null>) {
  return {
    'workspace:open': () => s.open(pick),
    'workspace:current': () => s.current(),
    'workspace:list': ({ path }: { path: string }) => s.list(path),
    'workspace:read': ({ path }: { path: string }) => s.read(path),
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
    root: () => ws?.root ?? null,
    workspace: () => ws,
    list: (rel) => need().ws.list(rel),
    read: (rel) => need().ws.read(rel),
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
  };
}
