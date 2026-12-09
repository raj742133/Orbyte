// Today tab (Notes): a daily planner. Items dated today in the project's linked Notion database (or its open items when
// the database has no date column), ticked off with a click, next to the open items of TODO.md. Notion is contacted
// only when this tab is opened or refreshed, and only if the user connected it and linked a database.
import { useCallback, useEffect, useState } from 'react';
import { Icon } from './icons';
import { useApi } from './project-api';
import { parseTodos, TODO_PATH, type Todo } from './todos';

type Item = { id: string; title: string; done: boolean };
const isoToday = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

export function TodayPanel({ onOpen }: { onOpen?: (tab: 'todo' | 'notion') => void } = {}) {
  const api = useApi();
  const [date] = useState(isoToday);
  const [notion, setNotion] = useState<{ state: 'off' | 'unlinked' | 'loading' | 'ready' | 'error'; items: Item[]; dateColumn: string | null; msg?: string }>({ state: 'loading', items: [], dateColumn: null });
  const [local, setLocal] = useState<Todo[]>([]);

  const load = useCallback(async () => {
    const t = await api.workspace.read({ path: TODO_PATH });
    setLocal(t.ok ? parseTodos(t.data.content).filter((x) => !x.done) : []);
    const s = await api.notion?.status({});
    if (!s?.ok || !s.data.connected) return setNotion({ state: 'off', items: [], dateColumn: null });
    if (!s.data.linked) return setNotion({ state: 'unlinked', items: [], dateColumn: null });
    setNotion((n) => ({ ...n, state: 'loading' }));
    const r = await api.notion.today({ date });
    if (r.ok) setNotion({ state: 'ready', items: r.data.items, dateColumn: r.data.dateColumn });
    else setNotion({ state: 'error', items: [], dateColumn: null, msg: r.message });
  }, [api, date]);
  useEffect(() => void load(), [load]);

  const tick = async (it: Item) => {
    setNotion((n) => ({ ...n, items: n.items.map((x) => (x.id === it.id ? { ...x, done: !it.done } : x)) }));
    const r = await api.notion.setDone({ id: it.id, done: !it.done });
    if (!r.ok) {
      setNotion((n) => ({ ...n, msg: r.message, items: n.items.map((x) => (x.id === it.id ? it : x)) }));
    }
  };

  const nice = new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
  const left = notion.items.filter((i) => !i.done).length;
  return (
    <div className="notes-page">
      <div className="notes-scroll">
        <div className="notes-column today" aria-label="Today">
          <header className="today-head">
            <span className="notes-empty-icon" aria-hidden="true">
              <Icon name="calendar" />
            </span>
            <div className="today-title">
              <h3>{nice}</h3>
              <span className="small muted">{notion.state === 'ready' ? `${left} of ${notion.items.length} left in Notion` : 'Your day at a glance'}</span>
            </div>
            <button type="button" className="icon-btn ghost" aria-label="Refresh today" title="Refresh" onClick={() => void load()}>
              <Icon name="refresh" />
            </button>
          </header>
          <section className="today-sec" aria-label="Notion">
            <h4 className="notes-sec-h">
              <Icon name="book" />
              Notion
              {notion.dateColumn ? <span className="muted"> · {notion.dateColumn} is today</span> : notion.state === 'ready' ? <span className="muted"> · open items (no date column)</span> : null}
            </h4>
            {notion.state === 'off' || notion.state === 'unlinked' ? (
              <div className="today-cta">
                <p className="small muted">{notion.state === 'off' ? "Connect Notion to see today's items here." : 'Link a Notion database to see its items for today.'}</p>
                {onOpen ? (
                  <button type="button" className="btn small" onClick={() => onOpen('notion')}>
                    <Icon name="book" /> {notion.state === 'off' ? 'Connect Notion' : 'Link a database'}
                  </button>
                ) : null}
              </div>
            ) : null}
            {notion.state === 'loading' ? <p className="small muted">Reading Notion…</p> : null}
            {notion.state === 'error' || notion.msg ? <p className="small proof-error" role="alert">{notion.msg}</p> : null}
            {notion.state === 'ready' && notion.items.length === 0 ? <p className="small muted">Nothing planned for today.</p> : null}
            {notion.items.length > 0 ? (
              <ul className="todo-list">
                {notion.items.map((it) => (
                  <li key={it.id} className="todo-row" data-done={it.done || undefined}>
                    <span className="tick">
                      <input type="checkbox" checked={it.done} aria-label={`${it.done ? 'Reopen' : 'Finish'} ${it.title}`} onChange={() => void tick(it)} />
                      <Icon name="check" />
                    </span>
                    <span className="todo-title">{it.title}</span>
                  </li>
                ))}
              </ul>
            ) : null}
          </section>
          <section className="today-sec" aria-label="Open to-dos">
            <h4 className="notes-sec-h">
              <Icon name="listChecks" />
              Open in TODO.md <span className="notes-count">{local.length}</span>
            </h4>
            {local.length === 0 ? (
              <div className="today-cta">
                <p className="small muted">No open to-dos.</p>
                {onOpen ? (
                  <button type="button" className="btn small" onClick={() => onOpen('todo')}>
                    <Icon name="plus" /> Add a to-do
                  </button>
                ) : null}
              </div>
            ) : (
              <ul className="todo-list">
                {local.slice(0, 50).map((t) => (
                  <li key={t.id} className="todo-row today-row">
                    <span className="today-bullet" aria-hidden="true" />
                    <span className="todo-title">{t.title}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
