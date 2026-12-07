// Chat layout sidebar: one group per open folder, and under each only that folder's chats, with a "+" to start another
// chat in that folder. Picking a chat in another folder switches to that folder first. Not a global history.
// Each folder row has a menu to rename it (a label only) or remove it from the app, like Claude's sidebar.
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import type { TaskRun } from '../../shared/schemas/agent';
import { Icon } from './icons';
import { announceChatDeleted, openChat, useProjects } from './projects-context';
import { scopedApi, useProjectId } from './project-api';
import { requestResume } from './AssistantPane';

type External = { id: string; title: string; updatedAt: number };
const ago = (t: number) => {
  const m = Math.round((Date.now() - t) / 60000);
  return m < 60 ? `${Math.max(1, m)}m` : m < 1440 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
};

const OPEN: readonly TaskRun['status'][] = ['queued', 'running', 'awaiting-approval'];
const titleOf = (t: TaskRun) => t.title || `Task ${t.id.slice(0, 8)}`;
// Per-folder group colour (a label only), kept in localStorage by folder name.
const COLORS = ['#5b9cff', '#3ecf8e', '#f5a524', '#f05d6c', '#b07cff', '#2cc5d6', '#e879b9', '#8a94a6'] as const;
const COLOR_KEY = 'orbyte:project-colors';
const loadColors = (): Record<string, string> => {
  try {
    const v = JSON.parse(localStorage.getItem(COLOR_KEY) ?? '{}') as Record<string, unknown>;
    return Object.fromEntries(Object.entries(v).filter(([, c]) => typeof c === 'string' && (COLORS as readonly string[]).includes(c))) as Record<string, string>;
  } catch {
    return {};
  }
};

export function ChatTree({ openId, query }: { /** The chat open in the showing folder's pane. */ openId: string | null; query: string }) {
  const projects = useProjects();
  const myId = useProjectId();
  const [confirm, setConfirm] = useState<string | null>(null);
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [menu, setMenu] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [colors, setColors] = useState<Record<string, string>>(loadColors);
  const setColor = (folder: string, c: string | null) => {
    setColors((cur) => {
      const next = { ...cur };
      if (c) next[folder] = c;
      else delete next[folder];
      try { localStorage.setItem(COLOR_KEY, JSON.stringify(next)); } catch { /* storage can be blocked */ }
      return next;
    });
  };
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menu) return;
    const onDown = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenu(null);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setMenu(null);
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [menu]);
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
    await projects.refreshChats();
    projects.select(projectId);
    openChat(projectId, r.data.id);
  };
  // Claude Code sessions of each folder started anywhere (read from Claude Code's own history when a list is opened).
  const [extOpen, setExtOpen] = useState<ReadonlySet<string>>(new Set());
  const [ext, setExt] = useState<Record<string, External[] | null>>({});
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
  const toggle = (id: string) =>
    setFolded((cur) => {
      const next = new Set(cur);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  return (
    <div className="chat-tree">
      {hasFolders ? (
        <div className="chat-tree-head">
          <span className="chat-tree-title">Projects</span>
          <button type="button" className="icon-btn ghost" aria-label="Open folder" title="Open a folder as a new project" onClick={() => void projects.add()}>
            <Icon name="folderPlus" />
          </button>
        </div>
      ) : (
        <div className="chat-empty-state">
          <p className="muted small">No folder is open. Open one to start chatting about its code.</p>
          <button type="button" className="chat-add-folder" onClick={() => void projects.add()}>
            <Icon name="folder" /> Open folder…
          </button>
        </div>
      )}
      {shownProjects.map((p) => {
        const name = projects.labelOf(p.id);
        const all = projects.chats[p.id];
        const chats = all === null || all === undefined ? all : all.filter((t) => !q || titleOf(t).toLowerCase().includes(q));
        const isFolded = folded.has(p.id) && !q;
        const showing = p.id === projects.current;
        const color = p.name ? colors[p.name] : undefined;
        return (
          <section key={p.id} className="chat-group" aria-label={`${name} chats`} data-current={showing ? '' : undefined} data-colored={color ? '' : undefined} style={color ? ({ '--proj-color': color } as CSSProperties) : undefined}>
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
                  <span aria-hidden="true" className="dots">⋯</span>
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
                {chats.map((t) => {
                  const running = OPEN.includes(t.status);
                  const current = showing && p.id === myId && openId === t.id;
                  return (
                    <li key={t.id} className="history-row" aria-current={current ? 'true' : undefined}>
                      <button type="button" className="side-item" onClick={() => go(p.id, t.id)} title={new Date(t.createdAt).toLocaleString()}>
                        <span className="task-status dot" data-status={t.status} aria-hidden="true" />
                        <span className="side-item-text">{titleOf(t)}</span>
                      </button>
                      <button
                        type="button"
                        className="icon-btn ghost"
                        aria-label={`Fork ${titleOf(t)}`}
                        title="Fork: a new chat that starts with a copy of this conversation"
                        onClick={() => void fork(p.id, t.id)}
                      >
                        <Icon name="gitBranch" />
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
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        );
      })}
      {error ? (
        <p className="muted small" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
