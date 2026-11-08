// Assistant panel (Phase 4): start/cancel a task, pending patch approvals, and Flight Recorder history.
// Everything shown here (paths, diffs, summaries) came from a model or the workspace: it is rendered as
// text only. Approve/Reject/Delete go through the validated IPC contract; main decides what happens.
import { useCallback, useEffect, useState } from 'react';
import type { OrbyteBridge } from '../../shared/ipc/api';
import type { AgentEvent, PatchArtifact, TaskRun } from '../../shared/schemas/agent';
import type { Provider } from '../../shared/schemas/providers';

type Api = Pick<OrbyteBridge, 'tasks' | 'approvals' | 'providers'>;
type Pending = { taskId: string; patch: PatchArtifact };
type Detail = { events: AgentEvent[]; artifacts: PatchArtifact[] };

const POLL_MS = 2000;
const OPEN: readonly TaskRun['status'][] = ['queued', 'running', 'awaiting-approval'];
const PATCH_STATE: Record<PatchArtifact['state'], string> = {
  pending: 'Waiting for approval',
  approved: 'Approved, not yet applied',
  rejected: 'Rejected',
  applied: 'Applied',
  expired: 'Expired: not applied. The task stopped or the app restarted before approval; run the task again.',
  failed: 'Not applied: the file changed after the patch was prepared, or the write failed',
};

const short = (id: string) => id.slice(0, 8);
const when = (ms: number) => new Date(ms).toLocaleString();

/** Adds an Antigravity CLI provider. Only the mode and model are chosen here; the command is always `agy`. */
function ConnectCli({ api, onAdded }: { api: Api; onAdded: (p: Provider) => void }) {
  const [mode, setMode] = useState<'login' | 'adc'>('login');
  const [model, setModel] = useState('');
  const [ack, setAck] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const add = async () => {
    setBusy(true);
    const target = JSON.stringify({ command: 'agy', mode, ...(mode === 'login' ? { loginTermsAcknowledged: ack } : {}), ...(model.trim() ? { model: model.trim() } : {}) });
    const r = await api.providers.add({ label: mode === 'login' ? 'Antigravity CLI (signed in)' : 'Antigravity CLI (Cloud credentials)', kind: 'agent-cli', target });
    setBusy(false);
    if (r.ok) onAdded(r.data);
    else setError(r.message);
  };
  return (
    <form
      className="connect"
      aria-label="Connect Antigravity CLI"
      onSubmit={(e) => {
        e.preventDefault();
        void add();
      }}
    >
      <p className="muted small">Runs use the agy CLI installed on this computer and its own sign-in. Orbyte never reads that sign-in.</p>
      <label className="field">
        <span>Sign-in</span>
        <select value={mode} onChange={(e) => setMode(e.target.value as 'login' | 'adc')}>
          <option value="login">Signed-in Google account (your plan&apos;s quota)</option>
          <option value="adc">Google Cloud credentials (billed to the project)</option>
        </select>
      </label>
      <label className="field">
        <span>Model (optional)</span>
        <input value={model} onChange={(e) => setModel(e.target.value)} placeholder="CLI default" spellCheck={false} />
      </label>
      {mode === 'login' && (
        <label className="check">
          <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
          <span>I understand that Google does not support using agy from third-party apps on consumer plans, and that it may lead to account suspension.</span>
        </label>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <button type="submit" className="button" disabled={busy || (mode === 'login' && !ack)}>
        Connect
      </button>
    </form>
  );
}

function DiffView({ diff, label }: { diff: string; label: string }) {
  return (
    <pre className="diff" aria-label={label} tabIndex={0}>
      {diff.split('\n').map((line, i) => (
        <span key={i} className={line.startsWith('+') && !line.startsWith('+++') ? 'add' : line.startsWith('-') && !line.startsWith('---') ? 'del' : undefined}>
          {line || ' '}
        </span>
      ))}
    </pre>
  );
}

export function AssistantPane({ api }: { api: Api }) {
  const [pending, setPending] = useState<Pending[]>([]);
  const [tasks, setTasks] = useState<TaskRun[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const [p, t] = await Promise.all([api.approvals.pending(), api.tasks.list()]);
    if (p.ok) setPending(p.data);
    if (t.ok) setTasks(t.data);
    const failed = !p.ok ? p : !t.ok ? t : null;
    setError(failed && !failed.ok ? failed.message : null);
  }, [api]);

  const [providers, setProviders] = useState<Provider[]>([]);
  const [providerId, setProviderId] = useState('');
  const [prompt, setPrompt] = useState('');
  const [connecting, setConnecting] = useState(false);

  const loadProviders = useCallback(async () => {
    const r = await api.providers.list();
    if (!r.ok) return;
    const runnable = r.data.filter((p) => p.kind === 'agent-cli' && p.enabled);
    setProviders(runnable);
    setProviderId((cur) => (runnable.some((p) => p.id === cur) ? cur : (runnable[0]?.id ?? '')));
  }, [api]);

  useEffect(() => {
    void loadProviders();
  }, [loadProviders]);

  const active = tasks?.find((t) => OPEN.includes(t.status)) ?? null;
  const selected = providers.find((p) => p.id === providerId) ?? null;

  const runTask = async () => {
    setBusy(true);
    const r = await api.tasks.run({ providerId, prompt });
    setBusy(false);
    setError(r.ok ? null : r.message);
    if (r.ok) {
      setPrompt('');
      setOpen(r.data.id);
    }
    await refresh();
  };

  const cancelTask = async (taskId: string) => {
    const r = await api.tasks.cancel({ taskId });
    setError(r.ok ? null : r.message);
    await refresh();
  };

  const loadDetail = useCallback(
    async (taskId: string) => {
      const r = await api.tasks.export({ taskId });
      setDetail(r.ok ? { events: r.data.events, artifacts: r.data.artifacts } : null);
      if (!r.ok) setError(r.message);
    },
    [api],
  );

  useEffect(() => {
    void refresh();
    const id = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(id);
  }, [refresh]);

  useEffect(() => {
    setDetail(null);
    if (open) void loadDetail(open);
  }, [open, loadDetail]);

  const decide = async (item: Pending, decision: 'approve' | 'reject') => {
    setBusy(true);
    const r = await api.approvals.decide({ taskId: item.taskId, patchId: item.patch.id, decision });
    setBusy(false);
    setError(r.ok ? null : r.message);
    await refresh();
    if (open === item.taskId) await loadDetail(item.taskId);
  };

  const remove = async (taskId: string) => {
    if (confirmDelete !== taskId) return setConfirmDelete(taskId);
    setBusy(true);
    const r = await api.tasks.delete({ taskId });
    setBusy(false);
    setConfirmDelete(null);
    setError(r.ok ? null : r.message);
    if (open === taskId) setOpen(null);
    await refresh();
  };

  return (
    <div className="assistant">
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}

      <section aria-labelledby="new-task-h">
        <h3 id="new-task-h" className="assistant-h">
          New task
        </h3>
        {providers.length === 0 || connecting ? (
          <ConnectCli
            api={api}
            onAdded={(p) => {
              setConnecting(false);
              setProviderId(p.id);
              void loadProviders();
            }}
          />
        ) : (
          <form
            className="new-task"
            aria-label="New task"
            onSubmit={(e) => {
              e.preventDefault();
              if (!active && prompt.trim()) void runTask();
            }}
          >
            <label className="field">
              <span>Provider</span>
              <select value={providerId} onChange={(e) => setProviderId(e.target.value)}>
                {providers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </select>
            </label>
            {selected?.quotaNotice && <p className="muted small">{selected.quotaNotice}</p>}
            <label className="field">
              <span>Task</span>
              <textarea
                value={prompt}
                maxLength={8000}
                rows={4}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder="Describe the change. Edits come back as patches for you to approve."
              />
            </label>
            <div className="approval-actions">
              {active ? (
                <button type="button" className="button" onClick={() => void cancelTask(active.id)}>
                  Cancel task {short(active.id)}
                </button>
              ) : (
                <button type="submit" className="button primary" disabled={busy || !prompt.trim() || !providerId}>
                  Run
                </button>
              )}
              <button type="button" className="button ghost" onClick={() => setConnecting(true)}>
                Add provider
              </button>
            </div>
          </form>
        )}
      </section>

      <section aria-labelledby="approvals-h">
        <h3 id="approvals-h" className="assistant-h">
          Waiting for approval {pending.length > 0 && <span className="count">{pending.length}</span>}
        </h3>
        {pending.length === 0 ? (
          <p className="muted">No patches waiting.</p>
        ) : (
          <ul className="approval-list">
            {pending.map((item) => (
              <li key={item.patch.id} className="approval">
                <p className="approval-path" title={item.patch.path}>
                  {item.patch.path}
                </p>
                <p className="muted small">
                  Task {short(item.taskId)} · {item.patch.baseHash ? 'edits an existing file' : 'creates a new file'}
                </p>
                <DiffView diff={item.patch.diff} label={`Proposed change to ${item.patch.path}`} />
                <p className="muted small">Approving writes this file only if it has not changed since the patch was prepared. It runs nothing.</p>
                <div className="approval-actions">
                  <button type="button" className="button primary" disabled={busy} onClick={() => void decide(item, 'approve')}>
                    Approve and write
                  </button>
                  <button type="button" className="button" disabled={busy} onClick={() => void decide(item, 'reject')}>
                    Reject
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="history-h">
        <h3 id="history-h" className="assistant-h">
          Task history
        </h3>
        {tasks === null ? (
          <p className="muted">Loading…</p>
        ) : tasks.length === 0 ? (
          <p className="muted">No agent tasks yet.</p>
        ) : (
          <ul className="task-list">
            {tasks.map((t) => {
              const isOpen = OPEN.includes(t.status);
              const expanded = open === t.id;
              return (
                <li key={t.id} className="task">
                  <div className="task-row">
                    <button type="button" className="task-toggle" aria-expanded={expanded} onClick={() => setOpen(expanded ? null : t.id)}>
                      <span className="task-id">Task {short(t.id)}</span>
                      <span className="task-status" data-status={t.status}>
                        {t.status}
                      </span>
                      <span className="muted small">{when(t.createdAt)}</span>
                    </button>
                    <button
                      type="button"
                      className="button ghost"
                      disabled={busy || isOpen}
                      title={isOpen ? 'Cancel the task before deleting it' : 'Delete this task and its history'}
                      onClick={() => void remove(t.id)}
                      onBlur={() => confirmDelete === t.id && setConfirmDelete(null)}
                    >
                      {confirmDelete === t.id ? 'Confirm delete' : 'Delete'}
                    </button>
                  </div>
                  {expanded && (
                    <div className="task-detail">
                      {!detail ? (
                        <p className="muted">Loading…</p>
                      ) : (
                        <>
                          {detail.artifacts.length > 0 && (
                            <ul className="patch-list" aria-label="Patches">
                              {detail.artifacts.map((p) => (
                                <li key={p.id} data-state={p.state}>
                                  <span className="approval-path">{p.path}</span>
                                  <span className="patch-state">{PATCH_STATE[p.state]}</span>
                                </li>
                              ))}
                            </ul>
                          )}
                          <ol className="event-list" aria-label="Events">
                            {detail.events.map((e) => (
                              <li key={e.id}>
                                <span className="event-type">{e.type}</span> {e.summary}
                              </li>
                            ))}
                          </ol>
                        </>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
