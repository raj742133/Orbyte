// Ctrl+Y: past chats of the folder on screen, closed ones (Ctrl+W) first, with a filter. Picking one reopens it.
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { GO_PANE_EVENT } from './app-shortcuts';
import { Icon } from './icons';
import { openChat, useProjects } from './projects-context';
import { getSideLayout, PAST_CHATS_EVENT, reopenChat, subscribeSideLayout } from './sidebar-layout';
import { forkRows, loadForkLinks } from './forks';
import type { CSSProperties } from 'react';

export function PastChats() {
  const projects = useProjects();
  const layout = useSyncExternalStore(subscribeSideLayout, getSideLayout);
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const h = () => {
      setOpen(true);
      setQ('');
      setSel(0);
      requestAnimationFrame(() => input.current?.focus());
    };
    window.addEventListener(PAST_CHATS_EVENT, h);
    return () => window.removeEventListener(PAST_CHATS_EVENT, h);
  }, []);
  // Esc closes the dialog wherever focus is (the filter may not have focus yet).
  useEffect(() => {
    if (!open) return;
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [open]);
  if (!open || !projects) return null;
  const pid = projects.current;
  const closed = new Set(layout.closed);
  const all = projects.chats[pid] ?? [];
  const needle = q.trim().toLowerCase();
  const ordered = [...all.filter((t) => closed.has(t.id)), ...all.filter((t) => !closed.has(t.id))].filter((t) => !needle || (t.title ?? '').toLowerCase().includes(needle)).slice(0, 200);
  // Forks sit under their parent, indented, with a fork icon; the parent shows how many it has.
  const rows = forkRows(ordered, loadForkLinks());
  const items = rows.map((x) => x.chat);
  const pick = (id: string) => {
    reopenChat(id);
    setOpen(false);
    window.dispatchEvent(new CustomEvent(GO_PANE_EVENT, { detail: { projectId: pid, area: 'assistant' } }));
    openChat(pid, id);
  };
  return (
    <div className="confirm-backdrop" onPointerDown={(e) => e.target === e.currentTarget && setOpen(false)}>
      <div className="past-chats" role="dialog" aria-modal="true" aria-label="Past chats" onKeyDown={(e) => e.key === 'Escape' && setOpen(false)}>
        <div className="past-head">
          <Icon name="history" />
          <input
            ref={input}
            aria-label="Filter past chats"
            placeholder={`Past chats in ${projects.labelOf(pid)}`}
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setSel(0);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setOpen(false);
              else if (e.key === 'ArrowDown') setSel((s) => Math.min(items.length - 1, s + 1));
              else if (e.key === 'ArrowUp') setSel((s) => Math.max(0, s - 1));
              else if (e.key === 'Enter' && items[sel]) pick(items[sel].id);
              else return;
              e.preventDefault();
            }}
          />
        </div>
        <ul className="past-list" role="listbox" aria-label="Chats">
          {items.length === 0 ? <li className="muted small past-empty">{all.length ? 'No match.' : 'No chats in this folder yet. Press Ctrl+N to start one.'}</li> : null}
          {rows.map(({ chat: t, depth, parent, forks }, i) => (
            <li key={t.id} role="option" aria-selected={i === sel} data-fork={parent ? '' : undefined} style={depth ? ({ '--fork-depth': depth } as CSSProperties) : undefined}>
              <button type="button" className="past-item" title={parent ? `Forked from ${parent.title || `Task ${parent.id.slice(0, 8)}`}` : undefined} onMouseEnter={() => setSel(i)} onClick={() => pick(t.id)}>
                {parent ? (
                  <span className="fork-mark" role="img" aria-label={`Forked from ${parent.title || 'a chat'}`}>
                    <Icon name="fork" />
                  </span>
                ) : null}
                <span className="task-status dot" data-status={t.status} aria-hidden="true" />
                <span className="past-title">{t.title || `Task ${t.id.slice(0, 8)}`}</span>
                {forks ? (
                  <span className="fork-count small" aria-label={`${forks} fork${forks === 1 ? '' : 's'}`}>
                    <Icon name="fork" />
                    {forks}
                  </span>
                ) : null}
                {closed.has(t.id) ? <span className="small muted">closed</span> : null}
                <span className="small muted">{new Date(t.updatedAt).toLocaleDateString()}</span>
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
