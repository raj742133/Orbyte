// Assistant (Phase 4), laid out as the "AI Assistant" mockup: a chat column (one chat = one task) and a
// Context column (current file, project, the fixed tool policy, approvals and chat history).
// Everything shown here (prompts, paths, diffs, messages) is rendered as text only. Approve/Reject/Delete go
// through the validated IPC contract; main decides what happens.
import { Button } from '@astryxdesign/core/Button';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { OrbyteBridge } from '../../shared/ipc/api';
import type { AgentEvent, PatchArtifact, TaskRun } from '../../shared/schemas/agent';
import type { Provider } from '../../shared/schemas/providers';
import { Icon, type IconName } from './icons';

type Api = Pick<OrbyteBridge, 'tasks' | 'approvals' | 'providers'> & Partial<Pick<OrbyteBridge, 'events'>>;
type Pending = { taskId: string; patch: PatchArtifact };
type Detail = { taskId: string; events: AgentEvent[]; artifacts: PatchArtifact[] };
export type AssistantContext = { file?: string | null; project?: string | null; onApplied?: (path: string) => void };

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
// What the agent may do. This mirrors the main-process policy; it is shown, not chosen here.
const TOOLS: { name: string; icon: IconName; on: boolean; note: string }[] = [
  { name: 'Read files', icon: 'file', on: true, note: 'Inside the open folder' },
  { name: 'Edit files', icon: 'pencil', on: true, note: 'Only after you approve each patch' },
  { name: 'Run command', icon: 'terminal', on: false, note: 'Not available to the agent' },
  { name: 'Use browser', icon: 'globe', on: false, note: 'Not available to the agent' },
  { name: 'Run tests', icon: 'flask', on: false, note: 'Not available to the agent' },
];

const short = (id: string) => id.slice(0, 8);
const when = (ms: number) => new Date(ms).toLocaleString();
const payload = (e: AgentEvent): Record<string, unknown> => {
  try {
    const v: unknown = JSON.parse(e.redactedPayloadJson);
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};
const str = (v: unknown) => (typeof v === 'string' ? v : '');

/** Slugs from `agy models` (2026-11). The CLI stays the authority: an unknown slug fails there with its own message. */
const MODELS: [string, string][] = [
  ['gemini-3.8-flash-low', 'Gemini 3.8 Flash (Low), fastest'],
  ['gemini-3.8-flash-medium', 'Gemini 3.8 Flash (Medium)'],
  ['gemini-3.8-flash-high', 'Gemini 3.8 Flash (High)'],
  ['claude-sonnet-4-6', 'Claude Sonnet 4.6 (Thinking)'],
  ['claude-opus-4-6-thinking', 'Claude Opus 4.6 (Thinking)'],
  ['gpt-oss-120b-medium', 'GPT-OSS 120B (Medium)'],
];
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

/** Adds an Antigravity CLI provider. Only the mode and model are chosen here; the command is always `agy`. */
function ConnectCli({ api, onAdded, onCancel }: { api: Api; onAdded: (p: Provider) => void; onCancel?: () => void }) {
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
      <p className="connect-title">
        <Icon name="bot" /> Connect Antigravity CLI
      </p>
      <p className="muted small">Runs use the agy CLI installed on this computer and its own sign-in. Orbyte never reads that sign-in.</p>
      <label className="field">
        <span>Sign-in</span>
        <select value={mode} onChange={(e) => setMode(e.target.value as 'login' | 'adc')}>
          <option value="login">Google account (plan quota)</option>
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
      <div className="row-actions">
        <Button type="submit" variant="primary" label="Connect" isDisabled={busy || (mode === 'login' && !ack)} />
        {onCancel && (
          <Button variant="ghost" label="Cancel" onClick={onCancel} />
        )}
      </div>
    </form>
  );
}

/** A diff as a line-numbered code block, like the mockup's code card. */
function CodeBlock({ diff, label }: { diff: string; label: string }) {
  // File headers are dropped (the card already names the file); hunk headers become a separator and set the
  // new-file line numbers. Removed lines have no new-file number. The +/- marker stays so colour is not the only cue.
  let n = 1;
  const rows: { kind?: 'add' | 'del' | 'hunk'; num: string; text: string }[] = [];
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ')) continue;
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(line);
    if (hunk) {
      n = Number(hunk[1]);
      if (rows.length) rows.push({ kind: 'hunk', num: '', text: '⋯' });
      continue;
    }
    if (line.startsWith('-')) rows.push({ kind: 'del', num: '', text: line });
    else rows.push({ kind: line.startsWith('+') ? 'add' : undefined, num: String(n++), text: line });
  }
  if (rows.length && rows[rows.length - 1]!.text === '') rows.pop();
  return (
    <pre className="code" aria-label={label} tabIndex={0}>
      {rows.map((r, i) => (
        <span key={i} className="code-line" data-kind={r.kind}>
          <span className="code-num" aria-hidden="true">
            {r.num}
          </span>
          <span className="code-text">{r.text || ' '}</span>
        </span>
      ))}
    </pre>
  );
}

const STATUS_LABEL: Record<string, string> = {
  queued: 'Queued',
  running: 'Working',
  'awaiting-approval': 'Waiting for approval',
  completed: 'Done',
  failed: 'Failed',
  cancelled: 'Cancelled',
};
const statusLabel = (s: string) => STATUS_LABEL[s] ?? s;

/** Seconds since the task started, ticking once a second so a long CLI call visibly makes progress. */
function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  return <>{Math.max(0, Math.round((now - since) / 1000))}s</>;
}

function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <Button
      variant="ghost"
      label={done ? 'Copied' : 'Copy'}
      icon={<Icon name={done ? 'check' : 'copy'} />}
      onClick={() => {
        void navigator.clipboard.writeText(text).then(
          () => {
            setDone(true);
            setTimeout(() => setDone(false), 1200);
          },
          () => undefined,
        );
      }}
    />
  );
}

function PatchCard({ patch, pending, busy, onDecide }: { patch: PatchArtifact; pending: boolean; busy: boolean; onDecide: (d: 'approve' | 'reject') => void }) {
  return (
    <div className="msg-card" data-state={patch.state}>
      <div className="msg-card-head">
        <Icon name="fileCode" />
        <span className="msg-card-path" title={patch.path}>
          {patch.path}
        </span>
        <span className="chip" data-state={patch.state}>
          {pending ? (patch.baseHash ? 'Edit' : 'New file') : PATCH_STATE[patch.state]}
        </span>
      </div>
      <CodeBlock diff={patch.diff} label={`Proposed change to ${patch.path}`} />
      <div className="msg-card-actions">
        {pending && (
          <>
            <Button variant="secondary" label="Approve and write" icon={<Icon name="check" />} isDisabled={busy} onClick={() => onDecide('approve')} tooltip="Writes this file only if it has not changed since the patch was prepared. Runs nothing." />
            <Button variant="ghost" label="Reject" icon={<Icon name="x" />} isDisabled={busy} onClick={() => onDecide('reject')} />
          </>
        )}
        <CopyButton text={patch.diff} />
      </div>
    </div>
  );
}

/** Asks the shell to open the Terminal and run `agy`, which does its own browser sign-in. Orbyte never sees the credentials. */
export const SIGN_IN_EVENT = 'orbyte:agy-sign-in';
/** The Terminal may not be mounted while the Assistant is shown, so the request is also remembered until it is. */
export const signInRequest = { pending: false };
const requestSignIn = () => {
  signInRequest.pending = true;
  window.dispatchEvent(new Event(SIGN_IN_EVENT));
};
function isLoginCli(p: Provider | null): boolean {
  if (!p || p.kind !== 'agent-cli') return false;
  try {
    return (JSON.parse(p.target) as { mode?: unknown }).mode === 'login';
  } catch {
    return false;
  }
}

export function AssistantPane({ api, context = {} }: { api: Api; context?: AssistantContext }) {
  const [pending, setPending] = useState<Pending[]>([]);
  const [steps, setSteps] = useState<Record<string, string[]>>({});
  const [tasks, setTasks] = useState<TaskRun[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [providerId, setProviderId] = useState('');
  const [prompt, setPrompt] = useState('');
  const [runModel, setRunModel] = useState('');
  const [runEffort, setRunEffort] = useState('');
  const [connecting, setConnecting] = useState(false);
  const chatRef = useRef<HTMLDivElement>(null);

  const refresh = useCallback(async () => {
    const [p, t] = await Promise.all([api.approvals.pending(), api.tasks.list()]);
    if (p.ok) setPending(p.data);
    if (t.ok) setTasks(t.data);
    const failed = !p.ok ? p : !t.ok ? t : null;
    setError(failed && !failed.ok ? failed.message : null);
  }, [api]);

  const loadProviders = useCallback(async () => {
    const r = await api.providers.list();
    if (!r.ok) return;
    // The same CLI connected twice is one choice, not two identical rows.
    const seen = new Set<string>();
    const runnable = r.data.filter((p) => {
      const key = `${p.label}\n${p.target}`;
      if (p.kind !== 'agent-cli' || !p.enabled || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    setProviders(runnable);
    setProviderId((cur) => (runnable.some((p) => p.id === cur) ? cur : (runnable[0]?.id ?? '')));
  }, [api]);

  const loadDetail = useCallback(
    async (taskId: string) => {
      const r = await api.tasks.export({ taskId });
      if (r.ok) setDetail({ taskId, events: r.data.events, artifacts: r.data.artifacts });
      else setError(r.message);
    },
    [api],
  );

  useEffect(() => {
    void loadProviders();
  }, [loadProviders]);

  useEffect(() => {
    void refresh();
    const id = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(id);
  }, [refresh]);

  // Live steps pushed by the main process while the CLI works. Plain text only; the last few are kept per task.
  useEffect(
    () =>
      api.events?.on('tasks:progress', (e) =>
        setSteps((m) => {
          const cur = m[e.taskId] ?? [];
          return cur[cur.length - 1] === e.text ? m : { ...m, [e.taskId]: [...cur, e.text].slice(-8) };
        }),
      ),
    [api],
  );

  const active = tasks?.find((t) => OPEN.includes(t.status)) ?? null;
  const openTask = tasks?.find((t) => t.id === open) ?? null;
  const selected = providers.find((p) => p.id === providerId) ?? null;

  // Reload the open chat when it is first opened and on every poll while it is still running.
  const openStatus = openTask?.status;
  const pendingKey = pending.map((p) => p.patch.id).join();
  useEffect(() => {
    if (!open) return setDetail(null);
    void loadDetail(open);
  }, [open, openStatus, pendingKey, loadDetail]);
  useEffect(() => {
    if (!open || !openStatus || !OPEN.includes(openStatus)) return;
    const id = setInterval(() => void loadDetail(open), POLL_MS);
    return () => clearInterval(id);
  }, [open, openStatus, loadDetail]);

  useEffect(() => {
    const el = chatRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [detail]);

  const runTask = async () => {
    setBusy(true);
    const r = await api.tasks.run({ providerId, prompt, ...(runModel ? { model: runModel } : {}), ...(runEffort ? { effort: runEffort as (typeof EFFORTS)[number] } : {}) });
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

  const showConnect = providers.length === 0 || connecting;
  const chat = detail && detail.taskId === open ? detail : null;

  // Tell the workspace when a patch lands on disk, once per patch, so the Explorer and Editor show it.
  const appliedSeen = useRef(new Set<string>());
  const onApplied = context.onApplied;
  useEffect(() => {
    for (const p of chat?.artifacts ?? []) {
      if (p.state === 'applied' && !appliedSeen.current.has(p.id)) {
        appliedSeen.current.add(p.id);
        onApplied?.(p.path);
      }
    }
  }, [chat, onApplied]);
  const created = chat?.events.find((e) => e.type === 'task.created');
  const asked = created ? str(payload(created).prompt) : '';
  const replies = chat ? chat.events.filter((e) => e.type === 'model.response').map((e) => str(payload(e).message)).filter(Boolean) : [];
  const failures = chat ? chat.events.filter((e) => e.type === 'error' || e.type === 'patch.failed') : [];
  const runs = chat ? chat.events.filter((e) => e.type === 'provider.run') : [];
  const pendingIds = new Set(pending.map((p) => p.patch.id));
  // Orbyte cannot ask agy whether it is signed in, so Sign in is offered only on evidence that it is not:
  // a failure in the open chat, or the most recently finished task having failed.
  const lastDone = (tasks ?? []).filter((t) => t.status === 'completed' || t.status === 'failed').sort((a, b) => b.updatedAt - a.updatedAt)[0];
  const showSignIn = isLoginCli(selected) && (failures.length > 0 || lastDone?.status === 'failed');

  const providerSelect = (id: string) =>
    providers.length > 0 && (
      <label className="pill-select">
        <span className="sr-only">Provider</span>
        <Icon name="bot" />
        <select id={id} value={providerId} onChange={(e) => setProviderId(e.target.value)}>
          {providers.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </select>
        <Icon name="chevronDown" />
      </label>
    );

  return (
    <div className="asst">
      <div className="asst-main card">
        <header className="asst-head">
          <h3 className="asst-title">AI Assistant</h3>
          <span className="asst-head-end">
            <button type="button" className="icon-btn ghost asst-new" aria-label="Start a new chat" title="New chat" onClick={() => setOpen(null)}>
              <Icon name="pencil" />
            </button>
            <button type="button" className="icon-btn ghost" aria-label="Add provider" title="Add provider" onClick={() => setConnecting(true)}>
              <Icon name="plus" />
            </button>
          </span>
        </header>

        <div className="asst-chat" ref={chatRef} aria-live="polite">
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}

          {showConnect && (
            <div className="msg msg-assistant">
              <span className="avatar" aria-hidden="true">
                <Icon name="logo" />
              </span>
              <ConnectCli
                api={api}
                onCancel={providers.length > 0 ? () => setConnecting(false) : undefined}
                onAdded={(p) => {
                  setConnecting(false);
                  setProviderId(p.id);
                  void loadProviders();
                }}
              />
            </div>
          )}

          {!open && !showConnect && (
            <div className="asst-empty">
              <span className="asst-empty-icon" aria-hidden="true">
                <Icon name="logo" />
              </span>
              <p className="asst-empty-title">What should we build?</p>
              <p className="muted">Describe a change below. Edits come back as patches you approve before anything is written.</p>
            </div>
          )}

          {open && !chat && <p className="muted">Loading…</p>}

          {chat && openTask && (
            <>
              <div className="msg msg-user">
                <span className="avatar user" aria-hidden="true">
                  <Icon name="user" />
                </span>
                <p className="bubble">{asked || <span className="muted">Prompt not recorded for this task.</span>}</p>
              </div>
              <div className="msg msg-assistant">
                <span className="avatar" aria-hidden="true">
                  <Icon name="logo" />
                </span>
                <div className="msg-body">
                  <p className="msg-author">
                    {selected?.label.replace(/\s*\(.*\)$/, '') ?? 'Antigravity CLI'}
                    <span className="task-status" data-status={openTask.status}>
                      {statusLabel(openTask.status)}
                    </span>
                  </p>
                  {replies.map((m, i) => (
                    <p key={i} className="msg-text">
                      {m}
                    </p>
                  ))}
                  {chat.artifacts.map((p) => {
                    const item = pending.find((x) => x.patch.id === p.id);
                    return <PatchCard key={p.id} patch={p} pending={pendingIds.has(p.id)} busy={busy} onDecide={(d) => item && void decide(item, d)} />;
                  })}
                  {failures.map((e) => (
                    <p key={e.id} className="msg-text error">
                      {e.summary}
                    </p>
                  ))}
                  {OPEN.includes(openTask.status) && replies.length === 0 && chat.artifacts.length === 0 && <div className="muted typing" aria-live="polite"><p>Working with the Antigravity CLI… <Elapsed since={openTask.createdAt} /> <button type="button" className="link-btn" onClick={() => void cancelTask(openTask.id)}>Cancel</button></p>{(steps[openTask.id] ?? []).length > 0 && <ul className="agent-steps" aria-label="Agent steps">{(steps[openTask.id] ?? []).map((t, i, all) => <li key={i} className={i === all.length - 1 ? 'current' : undefined}>{t}</li>)}</ul>}</div>}
                  {openTask.status === 'completed' && replies.length === 0 && chat.artifacts.length === 0 && failures.length === 0 && <p className="muted">The assistant finished without a reply or a change.</p>}
                  {runs.map((e) => (
                    <p key={e.id} className="muted small">
                      {e.summary}
                    </p>
                  ))}
                </div>
              </div>
            </>
          )}
        </div>

        <form
          className="composer"
          aria-label="New task"
          onSubmit={(e) => {
            e.preventDefault();
            if (!active && prompt.trim() && providerId) void runTask();
          }}
        >
          <label className="sr-only" htmlFor="asst-prompt">
            Task
          </label>
          <textarea
            id="asst-prompt"
            value={prompt}
            maxLength={8000}
            rows={2}
            disabled={providers.length === 0}
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
            placeholder={providers.length === 0 ? 'Connect a provider to start.' : 'Describe the change. Enter to send, Shift+Enter for a new line.'}
          />
          <div className="composer-bar">
            {providerSelect('provider-composer')}
            {isLoginCli(selected) && (
              <>
                <label className="pill-select" title="Model for this run">
                <select aria-label="Model" value={runModel} onChange={(e) => setRunModel(e.target.value)}>
                  <option value="">Model: default</option>
                  {MODELS.map(([v, l]) => (
                    <option key={v} value={v}>{l}</option>
                  ))}
                </select>
                <Icon name="chevronDown" />
                </label>
                <label className="pill-select" title="Reasoning effort for this run">
                <select aria-label="Effort" value={runEffort} onChange={(e) => setRunEffort(e.target.value)}>
                  <option value="">Effort: default</option>
                  {EFFORTS.map((v) => (
                    <option key={v} value={v}>{v}</option>
                  ))}
                </select>
                <Icon name="chevronDown" />
                </label>
              </>
            )}
            {showSignIn && (
              <Button variant="ghost" label="Sign in" icon={<Icon name="terminal" />} onClick={requestSignIn} tooltip="Opens the Terminal and runs agy, which signs you in through your browser" />
            )}
            <span className="composer-spacer" />
            {active ? (
              <Button variant="secondary" label={`Cancel task ${short(active.id)}`} icon={<Icon name="square" />} onClick={() => void cancelTask(active.id)} />
            ) : (
              <button type="submit" className="icon-btn primary send" aria-label="Run" title="Run" disabled={busy || !prompt.trim() || !providerId}>
                <Icon name="send" />
              </button>
            )}
          </div>
          {selected?.quotaNotice && <p className="muted small composer-note">{selected.quotaNotice}</p>}
        </form>
      </div>

      <aside className="asst-side" aria-label="Context">
        <Button variant="primary" width="100%" label="New Chat" icon={<Icon name="plus" />} onClick={() => setOpen(null)} />

        <section className="card side-card" aria-labelledby="ctx-h">
          <h3 id="ctx-h" className="side-h">
            Context
          </h3>
          <ul className="ctx-list">
            <li>
              <Icon name="file" />
              <span>
                <span className="ctx-k">Current File</span>
                <span className="ctx-v" title={context.file ?? undefined}>
                  {context.file ? context.file.split(/[\\/]/).pop() : 'None'}
                </span>
              </span>
            </li>
            <li>
              <Icon name="folder" />
              <span>
                <span className="ctx-k">Project</span>
                <span className="ctx-v">{context.project ?? 'No folder open'}</span>
              </span>
            </li>
          </ul>
          <h3 className="side-h">Tools</h3>
          <ul className="tool-list">
            {TOOLS.map((t) => (
              <li key={t.name} title={`${t.note}. Fixed by the safety policy.`}>
                <Icon name={t.icon} />
                <span>{t.name}</span>
                <span className="switch" role="img" aria-label={t.on ? 'On' : 'Off'} data-on={t.on} />
              </li>
            ))}
          </ul>
        </section>

        <section className="card side-card" aria-labelledby="approvals-h">
          <h3 id="approvals-h" className="side-h">
            Waiting for approval {pending.length > 0 && <span className="count">{pending.length}</span>}
          </h3>
          {pending.length === 0 ? (
            <p className="muted small">No patches waiting.</p>
          ) : (
            <ul className="side-list">
              {pending.map((item) => (
                <li key={item.patch.id}>
                  <button type="button" className="side-item" onClick={() => setOpen(item.taskId)} title={item.patch.path}>
                    <Icon name="fileCode" />
                    <span className="side-item-text">{item.patch.path}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="card side-card grow" aria-labelledby="history-h">
          <h3 id="history-h" className="side-h">
            <Icon name="history" /> Chats
          </h3>
          {tasks === null ? (
            <p className="muted small">Loading…</p>
          ) : tasks.length === 0 ? (
            <p className="muted small">No agent tasks yet.</p>
          ) : (
            <ul className="side-list">
              {tasks.map((t) => {
                const isOpen = OPEN.includes(t.status);
                return (
                  <li key={t.id} className="history-row" aria-current={open === t.id ? 'true' : undefined}>
                    <button type="button" className="side-item" onClick={() => setOpen(t.id)} title={when(t.createdAt)}>
                      <span className="task-status dot" data-status={t.status} aria-hidden="true" />
                      <span className="side-item-text">
                        Task {short(t.id)}
                        <span className="muted small"> · {statusLabel(t.status)}</span>
                      </span>
                    </button>
                    <button
                      type="button"
                      className="icon-btn ghost"
                      disabled={busy || isOpen}
                      aria-label={confirmDelete === t.id ? 'Confirm delete' : 'Delete'}
                      title={isOpen ? 'Cancel the task before deleting it' : confirmDelete === t.id ? 'Click again to delete this task and its history' : 'Delete this task and its history'}
                      data-confirm={confirmDelete === t.id || undefined}
                      onClick={() => void remove(t.id)}
                      onBlur={() => confirmDelete === t.id && setConfirmDelete(null)}
                    >
                      <Icon name={confirmDelete === t.id ? 'check' : 'trash'} />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </aside>
    </div>
  );
}
