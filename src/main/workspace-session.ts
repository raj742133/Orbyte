// The one open workspace. Electron-free: index.ts supplies the native folder picker.
// The renderer never sends an absolute path; the root comes only from the picker (or the dev-only E2E override).
import { basename } from 'node:path';
import type { FileContent, GitDiff, GitStatus, ListResult, WorkspaceInfo, WriteResult } from '../shared/schemas/workspace';
import { AppError } from './errors';
import { createWorkspacePolicy, openWorkspaceRoot } from './fs-policy';
import { createGit, type Git } from './git';
import type { RetryLog } from './fs-retry';
import type { Handlers } from './ipc/router';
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
  gitStatus(): Promise<GitStatus>;
  gitDiff(rel: string): Promise<GitDiff>;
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
    'git:status': () => s.gitStatus(),
    'git:diff': ({ path }: { path: string }) => s.gitDiff(path),
  } satisfies Partial<Handlers>;
}

export function createWorkspaceSession(log?: RetryLog): WorkspaceSession {
  let ws: Workspace | null = null;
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
      ws = createWorkspace(createWorkspacePolicy(root), { log });
      git = createGit(root);
      return info();
    },
    current: info,
    root: () => ws?.root ?? null,
    workspace: () => ws,
    list: (rel) => need().ws.list(rel),
    read: (rel) => need().ws.read(rel),
    write: (rel, content, hash) => need().ws.write(rel, content, hash),
    gitStatus: () => need().git.status(),
    gitDiff: (rel) => need().git.diff(rel),
  };
}
