import type { DirEntry, GitStatus } from '../../shared/schemas/workspace';
import type { WorkspaceStore } from './workspace-store';

/** Single-letter Git badge for a path: worktree change wins over index change; '?' = untracked. */
function badge(git: GitStatus | null, path: string): string | null {
  const f = git?.files.find((x) => x.path === path);
  if (!f) return null;
  const c = f.worktree.trim() || f.index.trim();
  return c || null;
}

function Tree({ useWs, dir, depth }: { useWs: WorkspaceStore; dir: string; depth: number }) {
  const entries = useWs((s) => s.dirs[dir]);
  const expanded = useWs((s) => s.expanded);
  const git = useWs((s) => s.git);
  const openPath = useWs((s) => s.file?.path);
  const { toggle, openFile } = useWs.getState();
  if (!entries) return null;
  return (
    <ul role={depth === 0 ? 'tree' : 'group'} aria-label={depth === 0 ? 'Files' : undefined} className="tree">
      {entries.map((e: DirEntry) => {
        const isDir = e.kind === 'dir';
        const b = badge(git, e.path);
        return (
          <li key={e.path} role="treeitem" aria-expanded={isDir ? !!expanded[e.path] : undefined} aria-selected={openPath === e.path}>
            <button
              type="button"
              className="tree-row"
              style={{ paddingInlineStart: `calc(${depth} * var(--space-3) + var(--space-2))` }}
              title={e.path}
              disabled={e.kind === 'other'}
              onClick={() => (isDir ? void toggle(e.path) : void openFile(e.path))}
            >
              <span className="tree-caret" aria-hidden="true">
                {isDir ? (expanded[e.path] ? '▾' : '▸') : ''}
              </span>
              <span className="tree-name">{e.name}</span>
              {b && (
                <span className="git-badge" data-status={b} aria-label={`Git status ${b}`}>
                  {b}
                </span>
              )}
            </button>
            {isDir && expanded[e.path] && <Tree useWs={useWs} dir={e.path} depth={depth + 1} />}
          </li>
        );
      })}
    </ul>
  );
}

export function Explorer({ useWs }: { useWs: WorkspaceStore }) {
  const info = useWs((s) => s.info);
  const git = useWs((s) => s.git);
  const openFolder = useWs((s) => s.openFolder);
  return (
    <div className="explorer">
      <div className="explorer-head">
        <button type="button" className="button" onClick={() => void openFolder()}>
          {info ? 'Open another folder' : 'Open folder'}
        </button>
        {info && (
          <p className="explorer-root" title={info.root}>
            {info.name}
            {git?.isRepo && git.branch && <span className="branch"> · {git.branch}</span>}
          </p>
        )}
      </div>
      {info ? <Tree useWs={useWs} dir="" depth={0} /> : <p className="muted">No folder open.</p>}
    </div>
  );
}
