// Chat layout sidebar: one group per open folder, and under each only that folder's chats, with a "+" to start another
// chat in that folder. Picking a chat in another folder switches to that folder first. Not a global history.
// Each folder row has a menu to rename it (a label only) or remove it from the app, like Claude's sidebar.
import { Fragment, useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type DragEvent } from 'react';
import { byOrder, getSideLayout, moveBefore, sections, subscribeSideLayout, updateSideLayout } from './sidebar-layout';
import type { TaskRun } from '../../shared/schemas/agent';
import { Icon } from './icons';
import { announceChatDeleted, openChat, useProjects } from './projects-context';
import { scopedApi, useProjectId } from './project-api';
import { requestResume } from './AssistantPane';
import { isMacPlatform, projectKeyHint } from './app-shortcuts';
import { projectOrder } from './project-order';
import { forkRows, isSideChat, loadForkLinks, loadSideChats, saveForkLink } from './forks';
import { getProjectColors, PROJECT_COLORS, setProjectColor, subscribeProjectColors } from './project-colors';

type External = { id: string; title: string; updatedAt: number };
const ago = (t: number) => {
  const m = Math.round((Date.now() - t) / 60000);
  return m < 60 ? `${Math.max(1, m)}m` : m < 1440 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
};

const OPEN: readonly TaskRun['status'][] = ['queued', 'running', 'awaiting-approval'];
const titleOf = (t: TaskRun) => t.title || `Task ${t.id.slice(0, 8)}`;
// Per-folder colour (a label only): shared with the IDE layout's project tabs (project-colors.ts).
const COLORS = PROJECT_COLORS;

export function ChatTree({ openId, query }: { /** The chat open in the showing folder's pane. */ openId: string | null; query: string }) {
  const projects = useProjects();
  const myId = useProjectId();
  const [confirm, setConfirm] = useState<string | null>(null);
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [menu, setMenu] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const colors = useSyncExternalStore(subscribeProjectColors, getProjectColors);
  const setColor = setProjectColor;
  // Claude Code sessions of each folder started anywhere (read from Claude Code's own history when a list is opened).
  const [extOpen, setExtOpen] = useState<ReadonlySet<string>>(new Set());
  const [ext, setExt] = useState<Record<string, External[] | null>>({});
  const layout = useSyncExternalStore(subscribeSideLayout, getSideLayout);
  const [groupMenu, setGroupMenu] = useState<string | null>(null);
  const [groupRename, setGroupRename] = useState<string | null>(null);
  // Drag and drop: a folder (by folder name) or a chat (by task id, within its folder).
  const dragging = useRef<{ kind: 'folder'; name: string } | { kind: 'chat'; folder: string; id: string } | null>(null);
  const [dropAt, setDropAt] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [forkLinks, setForkLinks] = useState<Record<string, string>>(loadForkLinks);
  // Side chats ("Ask in side chat") stay out of the main list; they are listed in history (Ctrl+Y). Read per render: cheap.
  const sideChats = loadSideChats();
  const mac = isMacPlatform();
  useEffect(() => {
    if (!menu && !groupMenu) return;
    const onDown = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) {
        setMenu(null);
        setGroupMenu(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setMenu(null);
      setGroupMenu(null);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [menu, groupMenu]);
  if (!projects) return null;
  const q = query.trim().toLowerCase();
  // A project with no folder is only a placeholder; it is hidden once a real folder is open.
  const hasFolders = projects.list.some((p) => p.name !== null);
  const shownProjects = projects.list.filter((p) => p.name !== null);
  const startRename = (id: string, current: string) => {
    setMenu(null);
    setDraft(current);
    setRenaming(id);
  };
  const finishRename = (id: string, commit: boolean) => {
    setRenaming(null);
    if (commit) projects.rename(id, draft);
  };

  const go = (projectId: string, taskId: string | null) => {
    projects.select(projectId);
    openChat(projectId, taskId);
  };
  const remove = async (taskId: string) => {
    if (confirm !== taskId) return setConfirm(taskId);
    setConfirm(null);
    const r = await window.orbyte.tasks.delete({ taskId });
    setError(r.ok ? null : r.message);
    if (r.ok) announceChatDeleted(taskId);
    await projects.refreshChats();
  };
  const fork = async (projectId: string, taskId: string) => {
    const r = await scopedApi(window.orbyte, projectId).tasks.fork({ taskId });
    if (!r.ok) {
      setError(r.message);
      return;
    }
    saveForkLink(r.data.id, taskId);
    setForkLinks(loadForkLinks());
    await projects.refreshChats();
    projects.select(projectId);
    openChat(projectId, r.data.id);
  };
  const toggleExt = (pid: string) => {
    const opening = !extOpen.has(pid);
    setExtOpen((cur) => {
      const next = new Set(cur);
      if (!next.delete(pid)) next.add(pid);
      return next;
    });
    if (!opening) return;
    setExt((cur) => ({ ...cur, [pid]: null }));
    void scopedApi(window.orbyte, pid).tasks.external().then((r) => setExt((cur) => ({ ...cur, [pid]: r.ok ? r.data : [] })));
  };
  const resume = (pid: string, id: string) => {
    if (pid !== projects.current) projects.select(pid);
    // The project's Terminal mounts with the switch; give it a frame before typing.
    requestAnimationFrame(() => requestResume(id));
  };
  const newGroup = () => {
    const id = `g${Date.now().toString(36)}`;
    updateSideLayout((l) => ({ ...l, groups: [...l.groups, { id, name: 'New group' }] }));
    setDraft('New group');
    setGroupRename(id);
  };
  const editGroup = (id: string, patch: Partial<{ name: string; color: string | undefined; folded: boolean }>) =>
    updateSideLayout((l) => ({ ...l, groups: l.groups.map((g) => (g.id === id ? { ...g, ...patch } : g)) }));
  const deleteGroup = (id: string) =>
    updateSideLayout((l) => ({ ...l, groups: l.groups.filter((g) => g.id !== id), groupOf: Object.fromEntries(Object.entries(l.groupOf).filter(([, g]) => g !== id)) }));
  const setGroup = (folder: string, groupId: string | null) =>
    updateSideLayout((l) => {
      const groupOf = { ...l.groupOf };
      if (groupId) groupOf[folder] = groupId;
      else delete groupOf[folder];
      return { ...l, groupOf };
    });
  const allFolders = () => shownProjects.map((x) => x.name!).filter(Boolean);
  /** Drop a dragged folder before another folder (joining its group), or into a group (null target = its end). */
  const dropFolder = (beforeFolder: string | null, groupId: string | null) => {
    const d = dragging.current;
    dragging.current = null;
    setDropAt(null);
    if (!d || d.kind !== 'folder' || d.name === beforeFolder) return;
    updateSideLayout((l) => {
      const base = byOrder(allFolders(), (x) => x, l.order);
      const groupOf = { ...l.groupOf };
      if (groupId) groupOf[d.name] = groupId;
      else delete groupOf[d.name];
      return { ...l, order: moveBefore(base, d.name, beforeFolder), groupOf };
    });
  };
  const dropChat = (folder: string, beforeId: string, ids: string[]) => {
    const d = dragging.current;
    dragging.current = null;
    setDropAt(null);
    if (!d || d.kind !== 'chat' || d.folder !== folder || d.id === beforeId) return;
    updateSideLayout((l) => ({ ...l, chatOrder: { ...l.chatOrder, [folder]: moveBefore(byOrder(ids, (x) => x, l.chatOrder[folder] ?? []), d.id, beforeId) } }));
  };
  const over = (key: string) => (e: DragEvent) => {
    if (!dragging.current) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (dropAt !== key) setDropAt(key);
  };
  const toggle = (id: string) =>
    setFolded((cur) => {
      const next = new Set(cur);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const allFolded = shownProjects.length > 0 && shownProjects.every((p) => folded.has(p.id)) && layout.groups.every((g) => g.folded);
  const toggleAll = () => {
    const fold = !allFolded;
    setFolded(fold ? new Set(shownProjects.map((p) => p.id)) : new Set());
    updateSideLayout((l) => ({ ...l, groups: l.groups.map((g) => ({ ...g, folded: fold })) }));
  };
  const refreshAll = async () => {
    setRefreshing(true);
    try {
      await projects.refreshChats();
      for (const pid of extOpen) void scopedApi(window.orbyte, pid).tasks.external().then((r) => setExt((cur) => ({ ...cur, [pid]: r.ok ? r.data : [] })));
    } finally {
      setRefreshing(false);
    }
  };
  // Ctrl+1..9 hints, in the order the shortcut uses (this sidebar's order).
  const keyOf = new Map(projectOrder(projects.list, 'chat', layout).slice(0, 9).map((id, i) => [id, projectKeyHint(i + 1, mac)]));

  return (
    <div className="chat-tree" data-point="sidebar">
      {hasFolders ? (
        <div className="chat-tree-head">
          <span className="chat-tree-title">Projects</span>
          <span className="chat-tree-actions" role="toolbar" aria-label="Project actions">
            <button type="button" className="icon-btn ghost" aria-label="Open folder" title="Open folder: add a folder as a new project" onClick={() => void projects.add()}>
              <Icon name="folderOpen" />
            </button>
            <button type="button" className="icon-btn ghost" aria-label="New group" title="New project group (drag projects into it)" onClick={newGroup}>
              <Icon name="folderPlus" />
            </button>
            <button
              type="button"
              className="icon-btn ghost"
              aria-label={allFolded ? 'Expand all' : 'Collapse all'}
              title={allFolded ? 'Expand all projects' : 'Collapse all projects'}
              onClick={toggleAll}
            >
              <Icon name="collapseAll" />
            </button>
            <button type="button" className="icon-btn ghost" aria-label="Refresh chats" title="Refresh the chat lists" data-busy={refreshing || undefined} onClick={() => void refreshAll()}>
              <Icon name="refresh" />
            </button>
          </span>
        </div>
      ) : (
        <div className="chat-empty-state">
          <p className="muted small">No folder is open. Open one to start chatting about its code.</p>
          <button type="button" className="chat-add-folder" onClick={() => void projects.add()}>
            <Icon name="folder" /> Open folder…
          </button>
        </div>
      )}
      {sections(shownProjects, (x) => x.name ?? '', layout).map(({ group: g, items }) => (
        <Fragment key={g?.id ?? 'ungrouped'}>
          {g ? (
            <div
              className="proj-group-row"
              data-drop={dropAt === `g:${g.id}` ? '' : undefined}
              style={g.color ? ({ '--proj-color': g.color } as CSSProperties) : undefined}
              onDragOver={over(`g:${g.id}`)}
              onDragLeave={() => setDropAt(null)}
              onDrop={() => dropFolder(null, g.id)}
            >
              {groupRename === g.id ? (
                <input
                  className="proj-rename"
                  aria-label={`Rename group ${g.name}`}
                  value={draft}
                  maxLength={60}
                  autoFocus
                  onChange={(e) => setDraft(e.target.value)}
                  onFocus={(e) => e.currentTarget.select()}
                  onBlur={() => {
                    setGroupRename(null);
                    if (draft.trim()) editGroup(g.id, { name: draft.trim() });
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') e.currentTarget.blur();
                    if (e.key === 'Escape') setGroupRename(null);
                  }}
                />
              ) : (
                <button type="button" className="proj-group-head" aria-expanded={!g.folded} onClick={() => editGroup(g.id, { folded: !g.folded })} onDoubleClick={() => { setDraft(g.name); setGroupRename(g.id); }}>
                  <Icon name={g.folded ? 'chevronRight' : 'chevronDown'} />
                  <span className="proj-group-name">{g.name}</span>
                  <span className="small muted">{items.length}</span>
                </button>
              )}
              <div className="proj-menu-wrap" ref={groupMenu === g.id ? menuRef : undefined}>
                <button type="button" className="icon-btn ghost" aria-label={`More for group ${g.name}`} aria-haspopup="menu" aria-expanded={groupMenu === g.id} onClick={() => setGroupMenu(groupMenu === g.id ? null : g.id)}>
                  <Icon name="more" />
                </button>
                {groupMenu === g.id ? (
                  <div className="proj-menu" role="menu" aria-label={`${g.name} group actions`}>
                    <button type="button" role="menuitem" onClick={() => { setGroupMenu(null); setDraft(g.name); setGroupRename(g.id); }}>
                      <Icon name="pencil" /> Rename group
                    </button>
                    <div className="proj-colors" role="group" aria-label="Group colour">
                      {COLORS.map((c) => (
                        <button key={c} type="button" role="menuitemradio" aria-checked={g.color === c} aria-label={`Colour ${c}`} className="proj-swatch" style={{ background: c }} onClick={() => editGroup(g.id, { color: g.color === c ? undefined : c })} />
                      ))}
                    </div>
                    <button type="button" role="menuitem" className="danger" onClick={() => { setGroupMenu(null); deleteGroup(g.id); }}>
                      <Icon name="trash" /> Delete group (keeps its projects)
                    </button>
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}
          {g?.folded && !q ? null : items.map((p) => {
        const name = projects.labelOf(p.id);
        const all = projects.chats[p.id];
        const folder = p.name ?? '';
        const closed = new Set(layout.closed);
        const chats = all === null || all === undefined ? all : byOrder(all.filter((t) => !closed.has(t.id) && !isSideChat(t, sideChats) && (!q || titleOf(t).toLowerCase().includes(q))), (t) => t.id, layout.chatOrder[folder] ?? []);
        const isFolded = folded.has(p.id) && !q;
        const showing = p.id === projects.current;
        const color = (p.name ? colors[p.name] : undefined) ?? g?.color;
        return (
          <section
            key={p.id}
            className="chat-group"
            data-grouped={g ? '' : undefined}
            data-drop={dropAt === `f:${folder}` ? '' : undefined}
            onDragOver={(e) => dragging.current?.kind === 'folder' && over(`f:${folder}`)(e)}
            onDragLeave={() => setDropAt(null)}
            onDrop={() => dragging.current?.kind === 'folder' && dropFolder(folder, g?.id ?? null)} aria-label={`${name} chats`} data-current={showing ? '' : undefined} data-colored={color ? '' : undefined} style={color ? ({ '--proj-color': color } as CSSProperties) : undefined}>
            <div className="proj-row">
              {renaming === p.id ? (
                <input
                  className="proj-rename"
                  aria-label={`Rename ${name}`}
                  value={draft}
                  maxLength={60}
                  autoFocus
                  onChange={(e) => setDraft(e.target.value)}
                  onFocus={(e) => e.currentTarget.select()}
                  onBlur={() => finishRename(p.id, true)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') finishRename(p.id, true);
                    if (e.key === 'Escape') finishRename(p.id, false);
                  }}
                />
              ) : (
                <button
                  type="button"
                  className="proj-head"
                  draggable
                  onDragStart={(e) => {
                    dragging.current = { kind: 'folder', name: folder };
                    e.dataTransfer.effectAllowed = 'move';
                    e.dataTransfer.setData('text/plain', name);
                  }}
                  onDragEnd={() => { dragging.current = null; setDropAt(null); }}
                  aria-expanded={!isFolded}
                  title={isFolded ? `Show ${name}'s chats` : `Hide ${name}'s chats`}
                  onClick={() => {
                    toggle(p.id);
                    if (!showing) projects.select(p.id);
                  }}
                  onDoubleClick={() => startRename(p.id, name)}
                >
                  <span className="proj-avatar" aria-hidden="true">
                    {name.slice(0, 1).toUpperCase()}
                  </span>
                  <span className="proj-name">{name}</span>
                  {p.agents > 0 ? <span className="project-dot" data-running="" aria-label={`${p.agents} running`} /> : null}
                </button>
              )}
              {keyOf.has(p.id) && renaming !== p.id ? (
                <kbd className="proj-kbd" title={`Switch to ${name} with ${keyOf.get(p.id)}`} aria-hidden="true">
                  {keyOf.get(p.id)}
                </kbd>
              ) : null}
              <span className="proj-actions">
              <button type="button" className="icon-btn ghost" aria-label={`New chat in ${name}`} title={`New chat in ${name}`} onClick={() => go(p.id, null)}>
                <Icon name="plus" />
              </button>
              <div className="proj-menu-wrap" ref={menu === p.id ? menuRef : undefined}>
                <button
                  type="button"
                  className="icon-btn ghost"
                  aria-label={`More for ${name}`}
                  title="Rename or remove"
                  aria-haspopup="menu"
                  aria-expanded={menu === p.id}
                  onClick={() => setMenu(menu === p.id ? null : p.id)}
                >
                  <Icon name="more" />
                </button>
                {menu === p.id ? (
                  <div className="proj-menu" role="menu" aria-label={`${name} actions`}>
                    <button type="button" role="menuitem" onClick={() => startRename(p.id, name)}>
                      <Icon name="pencil" /> Rename
                    </button>
                    <div className="proj-colors" role="group" aria-label="Colour">
                      {COLORS.map((c) => (
                        <button key={c} type="button" role="menuitemradio" aria-checked={color === c} aria-label={`Colour ${c}`} className="proj-swatch" style={{ background: c }} onClick={() => p.name && setColor(p.name, color === c ? null : c)} />
                      ))}
                    </div>
                    {layout.groups.length ? (
                      <div className="proj-move" role="group" aria-label="Move to group">
                        <span className="small muted">Group</span>
                        <select aria-label={`Group for ${name}`} value={layout.groupOf[folder] ?? ''} onChange={(e) => { setGroup(folder, e.target.value || null); setMenu(null); }}>
                          <option value="">No group</option>
                          {layout.groups.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                        </select>
                      </div>
                    ) : null}
                    <button
                      type="button"
                      role="menuitem"
                      className="danger"
                      onClick={() => {
                        setMenu(null);
                        void projects.remove(p.id);
                      }}
                    >
                      <Icon name="trash" /> {p.id === 'default' ? 'Close folder' : 'Remove'}
                    </button>
                  </div>
                ) : null}
              </div>
              </span>
            </div>
            {isFolded || q ? null : (
              <div className="ext-sessions">
                <button type="button" className="ext-toggle small" aria-expanded={extOpen.has(p.id)} title="Claude Code sessions in this folder started anywhere, also outside Orbyte" onClick={() => toggleExt(p.id)}>
                  <Icon name={extOpen.has(p.id) ? 'chevronDown' : 'chevronRight'} /> Claude Code sessions
                </button>
                {extOpen.has(p.id) ? (
                  ext[p.id] === null || ext[p.id] === undefined ? (
                    <p className="muted small chat-empty">Looking…</p>
                  ) : ext[p.id]!.length === 0 ? (
                    <p className="muted small chat-empty">None in this folder yet.</p>
                  ) : (
                    <ul className="side-list ext-list" aria-label={`Claude Code sessions in ${name}`}>
                      {ext[p.id]!.map((s) => (
                        <li key={s.id} className="history-row">
                          <button type="button" className="side-item ext-item" title={`Resume in the Terminal (claude --resume). Last active ${new Date(s.updatedAt).toLocaleString()}`} onClick={() => resume(p.id, s.id)}>
                            <Icon name="terminal" />
                            <span className="side-item-text">{s.title}</span>
                            <span className="ext-ago small muted">{ago(s.updatedAt)}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )
                ) : null}
              </div>
            )}
            {isFolded ? null : chats === undefined || chats === null ? (
              <p className="muted small chat-empty">Loading…</p>
            ) : chats.length === 0 ? (
              <p className="muted small chat-empty">{q ? 'No match.' : 'No chats yet. Use + to start one.'}</p>
            ) : (
              <ul className="side-list">
                {forkRows(chats, forkLinks).map(({ chat: t, depth, parent, forks }) => {
                  const running = OPEN.includes(t.status);
                  const current = showing && p.id === myId && openId === t.id;
                  return (
                    <li
                      key={t.id}
                      className="history-row"
                      data-fork={parent ? '' : undefined}
                      style={depth ? ({ '--fork-depth': depth } as CSSProperties) : undefined}
                      aria-current={current ? 'true' : undefined}
                      data-drop={dropAt === `c:${t.id}` ? '' : undefined}
                      onDragOver={(e) => dragging.current?.kind === 'chat' && dragging.current.folder === folder && over(`c:${t.id}`)(e)}
                      onDragLeave={() => setDropAt(null)}
                      onDrop={() => dropChat(folder, t.id, chats.map((c) => c.id))}
                    >
                      <button
                        type="button"
                        className="side-item"
                        data-point="session-row"
                        data-task={t.id}
                        draggable={!q}
                        onDragStart={(e) => {
                          dragging.current = { kind: 'chat', folder, id: t.id };
                          e.dataTransfer.effectAllowed = 'move';
                          e.dataTransfer.setData('text/plain', titleOf(t));
                        }}
                        onDragEnd={() => { dragging.current = null; setDropAt(null); }}
                        onClick={() => go(p.id, t.id)} title={parent ? `Forked from ${titleOf(parent)} · ${new Date(t.createdAt).toLocaleString()}` : new Date(t.createdAt).toLocaleString()}>
                        {parent ? (
                          <span className="fork-mark" aria-label={`Forked from ${titleOf(parent)}`} role="img">
                            <Icon name="fork" />
                          </span>
                        ) : null}
                        <span className="task-status dot" data-status={t.status} aria-hidden="true" />
                        <span className="side-item-text">{titleOf(t)}</span>
                        {forks ? (
                          <span className="fork-count small" title={`${forks} fork${forks === 1 ? '' : 's'}`} aria-label={`${forks} fork${forks === 1 ? '' : 's'}`}>
                            <Icon name="fork" />
                            {forks}
                          </span>
                        ) : null}
                      </button>
                      {/* Row actions show on hover or keyboard focus, so titles get the full width. */}
                      <span className="row-actions" data-pinned={confirm === t.id || undefined}>
                      <button
                        type="button"
                        className="icon-btn ghost"
                        aria-label={`Fork ${titleOf(t)}`}
                        title="Fork: a new chat that starts with a copy of this conversation"
                        onClick={() => void fork(p.id, t.id)}
                      >
                        <Icon name="fork" />
                      </button>
                      <button
                        type="button"
                        className="icon-btn ghost"
                        disabled={running}
                        aria-label={confirm === t.id ? `Confirm delete ${titleOf(t)}` : `Delete ${titleOf(t)}`}
                        title={running ? 'Cancel the task before deleting it' : confirm === t.id ? 'Click again to delete this chat and its history' : 'Delete this chat and its history'}
                        data-confirm={confirm === t.id || undefined}
                        onClick={() => void remove(t.id)}
                        onBlur={() => confirm === t.id && setConfirm(null)}
                      >
                        <Icon name={confirm === t.id ? 'check' : 'trash'} />
                      </button>
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        );
      })}
        </Fragment>
      ))}
      {error ? (
        <p className="muted small" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
