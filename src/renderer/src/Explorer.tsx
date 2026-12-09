import { confirmDialog } from './ConfirmDialog';
import { useApi } from './project-api';
import { toast } from './Toast';
import { Button } from '@astryxdesign/core/Button';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { DirEntry, GitStatus } from '../../shared/schemas/workspace';
import { Icon, fileIconFor } from './icons';
import type { WorkspaceStore } from './workspace-store';

/** Single-letter Git badge for a path: worktree change wins over index change; '?' = untracked. */
function badge(git: GitStatus | null, path: string): string | null {
  const f = git?.files.find((x) => x.path === path);
  if (!f) return null;
  const c = f.worktree.trim() || f.index.trim();
  return c || null;
}

interface Ops {
  renaming: string | null;
  setRenaming(p: string | null): void;
  menu(e: React.MouseEvent, entry: DirEntry): void;
  more(e: React.MouseEvent<HTMLElement>, entry: DirEntry): void;
  remove(entry: DirEntry): void;
}

function RenameInput({ useWs, entry, ops }: { useWs: WorkspaceStore; entry: DirEntry; ops: Ops }) {
  const [v, setV] = useState(entry.name);
  const [cancelled, setCancelled] = useState(false);
  const done = async () => {
    const name = v.trim();
    ops.setRenaming(null);
    if (cancelled || !name || name === entry.name || /[\\/]/.test(name)) return;
    const parent = entry.path.includes('/') ? entry.path.slice(0, entry.path.lastIndexOf('/') + 1) : '';
    await useWs.getState().renameEntry(entry.path, parent + name);
  };
  return (
    <input
      autoFocus
      className="explorer-new-input tree-rename"
      aria-label={`Rename ${entry.name}`}
      value={v}
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => setV(e.target.value)}
      onBlur={() => void done()}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur();
        if (e.key === 'Escape') {
          setCancelled(true);
          ops.setRenaming(null);
        }
      }}
    />
  );
}

function Tree({ useWs, dir, depth, ops }: { useWs: WorkspaceStore; dir: string; depth: number; ops: Ops }) {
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
            {ops.renaming === e.path ? (
              <div className="tree-row" style={{ paddingInlineStart: `calc(${depth} * var(--space-3) + var(--space-2))` }}>
                <RenameInput useWs={useWs} entry={e} ops={ops} />
              </div>
            ) : (
            <button
              type="button"
              onContextMenu={(ev) => ops.menu(ev, e)}
              onKeyDown={(ev) => {
                if (ev.key === 'F2') ops.setRenaming(e.path);
                if (ev.key === 'Delete') ops.remove(e);
              }}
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
                <Icon name={isDir ? (expanded[e.path] ? 'folderOpen' : 'folder') : fileIconFor(e.name)} />
              </span>
              <span className="tree-name">{e.name}</span>
              {b && (
                <span className="git-badge" data-status={b} aria-label={`Git status ${b}`}>
                  {b}
                </span>
              )}
            </button>
            )}
            {ops.renaming !== e.path && (
              <button
                type="button"
                className="tree-more"
                aria-label={`More actions for ${e.name}`}
                aria-haspopup="menu"
                onClick={(ev) => {
                  ev.stopPropagation();
                  ops.more(ev, e);
                }}
              >
                <Icon name="more" />
              </button>
            )}
            {isDir && expanded[e.path] && <Tree useWs={useWs} dir={e.path} depth={depth + 1} ops={ops} />}
          </li>
        );
      })}
    </ul>
  );
}

export function Explorer({ useWs }: { useWs: WorkspaceStore }) {
  const api = useApi();
  const info = useWs((s) => s.info);
  const git = useWs((s) => s.git);
  const openFolder = useWs((s) => s.openFolder);
  const error = useWs((s) => s.error);
  const [naming, setNaming] = useState<'file' | 'folder' | null>(null);
  const [name, setName] = useState('');
  const [createError, setCreateError] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; entry: DirEntry } | null>(null);
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    window.addEventListener('click', close);
    window.addEventListener('blur', close);
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && close();
    window.addEventListener('keydown', esc);
    return () => {
      window.removeEventListener('keydown', esc);
      window.removeEventListener('click', close);
      window.removeEventListener('blur', close);
    };
  }, [menu]);
  const startNaming = (kind: 'file' | 'folder', prefix = '') => {
    setName(prefix);
    setCreateError(null);
    setNaming(kind);
  };
  const submit = async () => {
    const path = name.trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
    if (!path) return setNaming(null);
    const st = useWs.getState();
    if (await (naming === 'folder' ? st.createFolder(path) : st.createFile(path))) {
      setName('');
      setNaming(null);
      setCreateError(null);
    } else {
      // Kept locally: a directory refresh (file watcher) clears the store's error, which would hide this one.
      setCreateError(useWs.getState().error);
    }
  };
  const remove = async (entry: DirEntry) => {
    const dirty = useWs.getState().tabs.filter((t) => (t.path === entry.path || t.path.startsWith(`${entry.path}/`)) && t.draft !== t.content).length;
    const warn = dirty ? `\n\n${dirty} open file(s) have unsaved changes that will be lost.` : '';
    if (await confirmDialog(`Move "${entry.name}" to the Recycle Bin?${warn}`, 'Move to Recycle Bin')) void useWs.getState().deleteEntry(entry.path);
  };
  const copy = (text: string) => void navigator.clipboard?.writeText(text).then(() => toast('Copied.')).catch(() => undefined);
  const absolute = (rel: string) => {
    const root = info?.root ?? '';
    const sep = root.includes('\\') ? '\\' : '/';
    return `${root}${sep}${rel.split('/').join(sep)}`;
  };
  const duplicate = async (entry: DirEntry) => {
    const st = useWs.getState();
    const r = await api.workspace.read({ path: entry.path });
    if (!r.ok) return;
    const dir = entry.path.includes('/') ? entry.path.slice(0, entry.path.lastIndexOf('/') + 1) : '';
    const dot = entry.name.lastIndexOf('.');
    const stem = dot > 0 ? entry.name.slice(0, dot) : entry.name;
    const ext = dot > 0 ? entry.name.slice(dot) : '';
    const taken = new Set((st.dirs[dir.replace(/\/$/, '')] ?? []).map((x) => x.name));
    let n = 1;
    let name = `${stem} copy${ext}`;
    while (taken.has(name)) name = `${stem} copy ${++n}${ext}`;
    if (await st.createFile(dir + name)) {
      st.edit(r.data.content);
      await st.save();
    }
  };
  const ops: Ops = {
    renaming,
    setRenaming,
    remove,
    menu: (e, entry) => {
      e.preventDefault();
      setMenu({ x: e.clientX, y: e.clientY, entry });
    },
    more: (e, entry) => {
      const r = e.currentTarget.getBoundingClientRect();
      setMenu({ x: Math.max(8, r.right - 190), y: r.bottom + 2, entry });
    },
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
          {/* Find in files lives with the files (it left the dock); Ctrl+Shift+F still opens it from anywhere. */}
          <button
            type="button"
            className="icon-btn"
            aria-label="Search in files"
            title="Search in files (Ctrl+Shift+F)"
            onClick={() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, shiftKey: true, bubbles: true }))}
          >
            <Icon name="search" />
          </button>
          <button type="button" className="icon-btn" aria-label="New file" title="New file" onClick={() => startNaming('file')}>
            <Icon name="filePlus" />
          </button>
          <button type="button" className="icon-btn" aria-label="New folder" title="New folder" onClick={() => startNaming('folder')}>
            <Icon name="folderPlus" />
          </button>
          <button type="button" className="icon-btn" aria-label="Refresh Explorer" title="Refresh Explorer" onClick={() => void useWs.getState().syncFromDisk()}>
            <Icon name="refresh" />
          </button>
          <button type="button" className="icon-btn" aria-label="Collapse all folders" title="Collapse all folders" onClick={() => useWs.setState({ expanded: {} })}>
            <Icon name="collapseAll" />
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label="Open another folder"
            title="Open another folder"
            onClick={() => void openFolder()}
          >
            <Icon name="folderOpen" />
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
            aria-label={naming === 'folder' ? 'New folder name' : 'New file name'}
            placeholder={naming === 'folder' ? 'folder/name, then Enter' : 'folder/name.ts, then Enter'}
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setCreateError(null);
            }}
            onKeyDown={(e) => e.key === 'Escape' && setNaming(null)}
          />
          {(createError ?? error) && <p className="error small" role="alert">{createError ?? error}</p>}
        </form>
      )}
      {info && <Tree useWs={useWs} dir="" depth={0} ops={ops} />}
      {/* In a portal: the panel's paint containment would otherwise make this fixed menu relative to (and clipped by) the panel. */}
      {menu && createPortal(
        <ul className="ctx-menu" role="menu" aria-label={`Actions for ${menu.entry.name}`} style={{ left: Math.min(menu.x, window.innerWidth - 200), top: Math.min(menu.y, window.innerHeight - 250) }}>
          {menu.entry.kind === 'dir' && (
            <>
              <li role="none"><button type="button" role="menuitem" onClick={() => startNaming('file', `${menu.entry.path}/`)}>New file</button></li>
              <li role="none"><button type="button" role="menuitem" onClick={() => startNaming('folder', `${menu.entry.path}/`)}>New folder</button></li>
            </>
          )}
          <li role="none"><button type="button" role="menuitem" onClick={() => setRenaming(menu.entry.path)}>Rename</button></li>
          {menu.entry.kind === 'file' && (
            <li role="none"><button type="button" role="menuitem" onClick={() => void duplicate(menu.entry)}>Duplicate</button></li>
          )}
          <li role="none"><button type="button" role="menuitem" onClick={() => void api.workspace.reveal({ path: menu.entry.path })}>Reveal in File Explorer</button></li>
          <li role="none"><button type="button" role="menuitem" onClick={() => copy(absolute(menu.entry.path))}>Copy path</button></li>
          <li role="none"><button type="button" role="menuitem" onClick={() => copy(menu.entry.path)}>Copy relative path</button></li>
          <li role="none"><button type="button" role="menuitem" onClick={() => remove(menu.entry)}>Delete</button></li>
        </ul>,
        document.body,
      )}
    </div>
  );
}
