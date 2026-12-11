// Session status line (Drift-style): one bar along the bottom of the window listing every chat that is working, waiting
// for you, or finished since you last looked, across all open projects. Click one to open it; Ctrl+Alt+A jumps to the
// next one that needs you (waiting first, then finished). Built only from tasks:list data the renderer already polls;
// titles are user/model text and render as plain text.
import { useEffect, useMemo, useState } from 'react';
import { openChat, useProjects } from './projects-context';
import { SEEN_KEY, lineItems, loadSeen, type LineItem, type LineState } from './status-line';
import { useIdeStatus } from './ide-bridge';

const LABEL: Record<LineState, string> = { working: 'Working', waiting: 'Needs you', done: 'Done', failed: 'Failed' };

export function StatusLine() {
  const projects = useProjects();
  const [seen, setSeen] = useState(loadSeen);
  const ide = useIdeStatus(typeof window === 'undefined' ? null : window.orbyte);
  const items = useMemo(() => (projects ? lineItems(projects.chats, projects.labelOf, seen) : []), [projects, seen]);

  const open = (it: LineItem) => {
    projects?.select(it.projectId);
    openChat(it.projectId, it.taskId);
    if (it.state === 'done' || it.state === 'failed') {
      setSeen((cur) => {
        const next = { ...cur, [it.taskId]: Date.now() };
        try {
          localStorage.setItem(SEEN_KEY, JSON.stringify(next));
        } catch {
          /* convenience only */
        }
        return next;
      });
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey && e.altKey && e.key.toLowerCase() === 'a')) return;
      const next = items.find((i) => i.state !== 'working');
      if (!next) return;
      e.preventDefault();
      open(next);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const counts = items.reduce<Record<LineState, number>>((m, i) => ((m[i.state] += 1), m), { working: 0, waiting: 0, done: 0, failed: 0 });
  // Badge, taskbar flash and "needs you" notification are the main process's job; it only gets the counts.
  const { waiting, done, failed } = counts;
  useEffect(() => {
    void window.orbyte?.app?.attention?.({ waiting, done, failed }).catch(() => undefined);
  }, [waiting, done, failed]);
  return (
    <div className="status-line" role="group" aria-label="Sessions" data-point="status-line">
      <span className="status-line-sum">
        {items.length === 0 ? (
          <span className="muted">No sessions running</span>
        ) : (
          (['waiting', 'working', 'done', 'failed'] as const)
            .filter((s) => counts[s])
            .map((s) => (
              <span key={s} className="status-line-count" data-state={s}>
                <i aria-hidden="true" /> {counts[s]} {LABEL[s].toLowerCase()}
              </span>
            ))
        )}
      </span>
      <ul className="status-line-list">
        {items.slice(0, 8).map((it) => (
          <li key={it.taskId}>
            <button type="button" className="status-chip" data-point="status-chip" data-task={it.taskId} data-state={it.state} title={`${LABEL[it.state]}: ${it.project} · ${it.title}`} onClick={() => open(it)}>
              <i aria-hidden="true" />
              <span className="status-chip-project">{it.project}</span>
              <span className="status-chip-title">{it.title}</span>
            </button>
          </li>
        ))}
      </ul>
      {items.some((i) => i.state !== 'working') ? <kbd className="status-line-hint">Ctrl+Alt+A next</kbd> : null}
      {ide && ide.clients > 0 ? (
        <span className="status-line-count status-line-ide" role="status" data-testid="ide-connected" title={`Claude Code in the terminal is connected to Orbyte (port ${ide.port ?? '?'}).`}>
          <i aria-hidden="true" /> Claude Code connected
        </span>
      ) : null}
    </div>
  );
}
