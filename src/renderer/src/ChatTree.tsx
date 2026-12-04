// Chat layout sidebar: one group per open folder, and under each only that folder's chats, with a "+" to start another
// chat in that folder. Picking a chat in another folder switches to that folder first. Not a global history.
// Each folder row has a menu to rename it (a label only) or remove it from the app, like Claude's sidebar.
import { useEffect, useRef, useState } from 'react';
import type { TaskRun } from '../../shared/schemas/agent';
import { Icon } from './icons';
import { announceChatDeleted, openChat, useProjects } from './projects-context';
import { useProjectId } from './project-api';

const OPEN: readonly TaskRun['status'][] = ['queued', 'running', 'awaiting-approval'];
const titleOf = (t: TaskRun) => t.title || `Task ${t.id.slice(0, 8)}`;

export function ChatTree({ openId, query }: { /** The chat open in the showing folder's pane. */ openId: string | null; query: string }) {
  const projects = useProjects();
  const myId = useProjectId();
  const [confirm, setConfirm] = useState<string | null>(null);
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [menu, setMenu] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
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
        return (
          <section key={p.id} className="chat-group" aria-label={`${name} chats`} data-current={showing ? '' : undefined}>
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
