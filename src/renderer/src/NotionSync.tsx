// Optional Notion sync for the to-do list. Nothing is sent until the user connects, links a database and presses Sync.
// The integration token is typed once, goes straight to the main process, and is never shown again.
// Two forms: "inline" (just the Sync button in the To-dos toolbar, once linked) and "page" (the Notion tab: connect, link, sync).
import { useCallback, useEffect, useState } from 'react';
import { Icon } from './icons';
import { useApi } from './project-api';
import { useTodoFile } from './todo-file';
import type { Todo } from './todos';
import type { WorkspaceStore } from './workspace-store';

type Status = { connected: boolean; name?: string; linked?: { databaseTitle?: string } };
type Merged = { title: string; done: boolean }[];

export function NotionSync({ todos, onMerged, variant = 'page' }: { todos: Todo[]; onMerged: (merged: Merged) => Promise<void>; variant?: 'inline' | 'page' }) {
  const api = useApi();
  const [status, setStatus] = useState<Status | null>(null);
  const [token, setToken] = useState('');
  const [database, setDatabase] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    const r = await api.notion?.status({});
    if (r?.ok) setStatus(r.data);
  }, [api]);
  useEffect(() => void refresh(), [refresh]);

  if (!api.notion) return variant === 'page' ? <p className="small muted">Notion is not available in this build.</p> : null;

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setMsg('');
    try {
      await fn();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'Notion request failed.');
    } finally {
      setBusy(false);
    }
  };
  const apply = (r: { ok: true; data: Status } | { ok: false; message: string }): boolean => {
    if (r.ok) {
      setStatus(r.data);
      return true;
    }
    setMsg(r.message);
    return false;
  };

  const connect = () =>
    run(async () => {
      if (apply(await api.notion.connect({ token }))) setToken('');
    });
  const link = () =>
    run(async () => {
      if (apply(await api.notion.link({ database }))) setDatabase('');
    });
  const sync = () =>
    run(async () => {
      const r = await api.notion.sync({ todos: todos.map((t) => ({ title: t.title, done: t.done })) });
      if (!r.ok) return void setMsg(r.message);
      await onMerged(r.data.todos);
      const { created, updated, pulled, skipped } = r.data;
      setMsg(`Synced: ${created} sent, ${pulled} pulled, ${updated} updated${skipped ? `, ${skipped} left out (list is full)` : ''}.`);
    });

  const linked = !!(status?.connected && status.linked);
  const syncBtn = (
    <button type="button" className="btn small" disabled={busy} onClick={() => void sync()}>
      <Icon name="refresh" />
      {busy ? 'Syncing…' : 'Sync with Notion'}
    </button>
  );

  if (variant === 'inline') {
    if (!linked) return null;
    return (
      <>
        {msg && <span className="small muted notion-inline-msg" role="status">{msg}</span>}
        {syncBtn}
      </>
    );
  }

  const step = !status?.connected ? 1 : !status.linked ? 2 : 3;
  return (
    <section className="notion-page" aria-label="Notion">
      <header className="notion-head">
        <span className="notes-empty-icon" aria-hidden="true">
          <Icon name="book" />
        </span>
        <div>
          <h3>Notion</h3>
          <p className="small muted">
            {linked ? `This project's TODO.md syncs with ${status?.linked?.databaseTitle ?? 'your Notion database'}.` : 'Keep TODO.md in step with a Notion database. Nothing is sent until you press Sync.'}
          </p>
        </div>
      </header>
      <ol className="notion-steps">
        <li className="notion-step" data-state={step > 1 ? 'done' : 'current'}>
          <span className="notion-step-dot" aria-hidden="true">{step > 1 ? <Icon name="check" /> : '1'}</span>
          <div className="notion-step-body">
            <strong>Connect</strong>
            {!status?.connected ? (
              <form className="notion-form" onSubmit={(e) => { e.preventDefault(); void connect(); }}>
                <p className="small muted">Paste a Notion integration secret (notion.so/profile/integrations). It is stored encrypted on this computer.</p>
                <div className="notion-row">
                  <input className="todo-input" type="password" autoComplete="off" aria-label="Notion integration secret" placeholder="Integration secret" value={token} onChange={(e) => setToken(e.target.value)} />
                  <button type="submit" className="btn small primary" disabled={busy || token.trim().length < 20}>Connect</button>
                </div>
              </form>
            ) : (
              <div className="notion-row">
                <span className="small muted">Connected{status.name ? ` to ${status.name}` : ''}.</span>
                <button type="button" className="btn small ghost" disabled={busy} onClick={() => void run(async () => void apply(await api.notion.disconnect()))}>Disconnect</button>
              </div>
            )}
          </div>
        </li>
        <li className="notion-step" data-state={step > 2 ? 'done' : step === 2 ? 'current' : 'todo'}>
          <span className="notion-step-dot" aria-hidden="true">{step > 2 ? <Icon name="check" /> : '2'}</span>
          <div className="notion-step-body">
            <strong>Link a database</strong>
            {step === 2 ? (
              <form className="notion-form" onSubmit={(e) => { e.preventDefault(); void link(); }}>
                <p className="small muted">Use a database that has a Name title and a checkbox column, and share it with your integration.</p>
                <div className="notion-row">
                  <input className="todo-input" aria-label="Notion database link" placeholder="Database link" value={database} onChange={(e) => setDatabase(e.target.value)} />
                  <button type="submit" className="btn small primary" disabled={busy || !database.trim()}>Link</button>
                </div>
              </form>
            ) : step > 2 ? (
              <div className="notion-row">
                <span className="small muted">{status?.linked?.databaseTitle ?? 'Linked'}</span>
                <button type="button" className="btn small ghost" disabled={busy} onClick={() => void run(async () => void apply(await api.notion.unlink()))}>Unlink this project</button>
              </div>
            ) : (
              <p className="small muted">After connecting.</p>
            )}
          </div>
        </li>
        <li className="notion-step" data-state={step === 3 ? 'current' : 'todo'}>
          <span className="notion-step-dot" aria-hidden="true">3</span>
          <div className="notion-step-body">
            <strong>Sync</strong>
            {step === 3 ? (
              <div className="notion-row">
                <span className="small muted">{todos.length} item{todos.length === 1 ? '' : 's'} in TODO.md</span>
                {syncBtn}
              </div>
            ) : (
              <p className="small muted">Sends and pulls items only when you press Sync.</p>
            )}
          </div>
        </li>
      </ol>
      {msg && <p className="small todo-note" role="status">{msg}</p>}
    </section>
  );
}

/** The Notion tab of the Notes area: the full connect / link / sync steps for this project's TODO.md. */
export function NotionPanel({ useWs }: { useWs: WorkspaceStore }) {
  const { root, todos, mutate } = useTodoFile(useWs);
  if (!root) {
    return (
      <div className="notes-empty">
        <span className="notes-empty-icon" aria-hidden="true">
          <Icon name="book" />
        </span>
        <p className="notes-empty-title">No folder open</p>
        <p className="small muted">Open a folder to sync its TODO.md with Notion.</p>
      </div>
    );
  }
  return (
    <div className="notes-page">
      <div className="notes-scroll">
        <div className="notes-column">
          <NotionSync variant="page" todos={todos} onMerged={(merged) => mutate(() => merged.map((t, i) => ({ id: `t${i}`, title: t.title, done: t.done })))} />
        </div>
      </div>
    </div>
  );
}
