import { Button } from '@astryxdesign/core/Button';
import { useState } from 'react';
import type { DirEntry, GitStatus } from '../../shared/schemas/workspace';
import { Icon } from './icons';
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
                {isDir && <Icon name={expanded[e.path] ? 'chevronDown' : 'chevronRight'} />}
              </span>
              <span className={`tree-icon${isDir ? ' is-dir' : ''}`} aria-hidden="true">
                <Icon name={isDir ? 'folder' : 'file'} />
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
  const error = useWs((s) => s.error);
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState('');
  const submit = async () => {
    const path = name.trim().replace(/\\/g, '/').replace(/^\/+/, '');
    if (!path) return setNaming(false);
    if (await useWs.getState().createFile(path)) {
      setName('');
      setNaming(false);
    }
  };
  return (
    <div className="explorer">
      {info ? (
        <div className="explorer-head">
          <p className="explorer-root" title={info.root}>
            <Icon name="folder" />
            <span className="explorer-name">{info.name}</span>
            {git?.isRepo && git.branch && <span className="branch"> · {git.branch}</span>}
          </p>
          <button type="button" className="icon-btn" aria-label="New file" title="New file" onClick={() => setNaming(true)}>
            <Icon name="file" />
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label="Open another folder"
            title="Open another folder"
            onClick={() => void openFolder()}
          >
            <Icon name="folder" />
          </button>
        </div>
      ) : (
        <div className="explorer-empty">
          <span className="empty-tile" aria-hidden="true">
            <Icon name="folder" />
          </span>
          <p>No folder open.</p>
          <Button variant="primary" label="Open folder" onClick={() => void openFolder()} />
        </div>
      )}
      {info && naming && (
        <form
          className="explorer-new"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <input
            autoFocus
            className="explorer-new-input"
            aria-label="New file name"
            placeholder="folder/name.ts, then Enter"
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => e.key === 'Escape' && setNaming(false)}
          />
          {error && <p className="error small" role="alert">{error}</p>}
        </form>
      )}
      {info && <Tree useWs={useWs} dir="" depth={0} />}
    </div>
  );
}
