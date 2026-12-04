// Optional Notion sync for the to-do list. Nothing is sent until the user connects, links a database and presses Sync.
// The integration token is typed once, goes straight to the main process, and is never shown again.
import { useCallback, useEffect, useState } from 'react';
import { useApi } from './project-api';
import type { Todo } from './todos';

type Status = { connected: boolean; name?: string; linked?: { databaseTitle?: string } };
type Merged = { title: string; done: boolean }[];

export function NotionSync({ todos, onMerged }: { todos: Todo[]; onMerged: (merged: Merged) => Promise<void> }) {
  const api = useApi();
  const [status, setStatus] = useState<Status | null>(null);
  const [open, setOpen] = useState(false);
  const [token, setToken] = useState('');
  const [database, setDatabase] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    const r = await api.notion?.status({});
    if (r?.ok) setStatus(r.data);
  }, [api]);
  useEffect(() => void refresh(), [refresh]);

  if (!api.notion) return null;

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

  const linked = status?.connected && status.linked;
  return (
    <section className="notion-sync">
      <button type="button" className="todo-done-head" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span className="todo-caret" aria-hidden="true">{open ? '▾' : '▸'}</span>
        Notion{linked ? ` · ${status.linked?.databaseTitle ?? 'linked'}` : status?.connected ? ' · connected' : ''}
      </button>
      {linked && (
        <button type="button" className="btn small" disabled={busy} onClick={() => void sync()}>
          {busy ? 'Syncing…' : 'Sync with Notion'}
        </button>
      )}
      {open && (
        <div className="notion-body">
          {!status?.connected ? (
            <form onSubmit={(e) => { e.preventDefault(); void connect(); }}>
              <p className="muted small">Paste a Notion integration secret (notion.so/profile/integrations). It is stored encrypted on this computer.</p>
              <input className="todo-input" type="password" autoComplete="off" aria-label="Notion integration secret" placeholder="Integration secret" value={token} onChange={(e) => setToken(e.target.value)} />
              <button type="submit" className="btn small" disabled={busy || token.trim().length < 20}>Connect</button>
            </form>
          ) : (
            <>
              <p className="muted small">Connected{status.name ? ` to ${status.name}` : ''}.</p>
              {!status.linked ? (
                <form onSubmit={(e) => { e.preventDefault(); void link(); }}>
                  <p className="muted small">Link this project to a Notion database that has a Name title and a checkbox column, and share it with your integration.</p>
                  <input className="todo-input" aria-label="Notion database link" placeholder="Database link" value={database} onChange={(e) => setDatabase(e.target.value)} />
                  <button type="submit" className="btn small" disabled={busy || !database.trim()}>Link</button>
                </form>
              ) : (
                <button type="button" className="btn small" disabled={busy} onClick={() => void run(async () => void apply(await api.notion.unlink()))}>Unlink this project</button>
              )}
              <button type="button" className="btn small" disabled={busy} onClick={() => void run(async () => void apply(await api.notion.disconnect()))}>Disconnect</button>
            </>
          )}
        </div>
      )}
      {msg && <p className="small todo-note" role="status">{msg}</p>}
    </section>
  );
}
