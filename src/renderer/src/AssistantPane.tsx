// Assistant (Phase 4), laid out as the "AI Assistant" mockup: a chat column (one chat = one task) and a
// Context column (current file, project, the fixed tool policy, approvals and chat history).
// Everything shown here (prompts, paths, diffs, messages) is rendered as text only. Approve/Reject/Delete go
// through the validated IPC contract; main decides what happens.
import { Button } from '@astryxdesign/core/Button';
import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { useDictation } from './dictation';
import type { OrbyteBridge, UsageEvent } from '../../shared/ipc/api';
import type { AgentEvent, PatchArtifact, TaskRun } from '../../shared/schemas/agent';
import type { Provider } from '../../shared/schemas/providers';
import type { SkillList } from '../../shared/schemas/skills';
import { Icon, type IconName } from './icons';
import { DictationNotes, VoiceWave } from './DictationNotes';
import { MAX_ITEMS, prepareFile, type Attached } from './attach';
import { ChatTree } from './ChatTree';
import { UsageMeters, kfmt, reset, type DayTotals } from './UsageMeters';
import { CHAT_DELETED_EVENT, INSERT_PROMPT_EVENT, OPEN_CHAT_EVENT, useProjects, type OpenChatDetail } from './projects-context';
import { useProjectId } from './project-api';

type Api = Pick<OrbyteBridge, 'tasks' | 'approvals' | 'providers'> & Partial<Pick<OrbyteBridge, 'events' | 'skills' | 'voice'>>;
type Pending = { taskId: string; patch: PatchArtifact };
type Detail = { taskId: string; events: AgentEvent[]; artifacts: PatchArtifact[] };
export type AssistantContext = { file?: string | null; project?: string | null; onApplied?: (path: string) => void; onRunning?: (running: boolean) => void };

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
/** Explicit Claude model IDs. Aliases (haiku/sonnet/opus) are resolved by the CLI and were observed serving a different model (2026-11: `haiku` ran claude-sonnet-5), so the dropdown pins IDs. The CLI still rejects any ID it does not support. */
const CLAUDE_MODELS: [string, string][] = [
  ['claude-haiku-4-5-20251001', 'Claude Haiku 4.5, fastest'],
  ['claude-sonnet-5-5', 'Claude Sonnet 5.5'],
  ['claude-sonnet-5', 'Claude Sonnet 5'],
  ['claude-opus-5', 'Claude Opus 5'],
  ['claude-opus-5-5', 'Claude Opus 5.5'],
  ['claude-fable-5-2', 'Claude Fable 5.2'],
];
/** Raw event names from the CLI stream (user_input, agent_response) mean nothing to a user; show only readable steps. */
const visibleSteps = (xs: string[] | undefined) => (xs ?? []).filter((t) => !/^[a-z]+(_[a-z]+)+$/.test(t.trim()));
/** "Antigravity CLI (login) ok in 28.4s" is a log line; the user only needs the duration. */
const took = (summary: string) => {
  const m = /(\w+) in ([\d.]+)s$/.exec(summary);
  return m ? (m[1] === 'ok' ? `Took ${m[2]}s` : `${m[1]} after ${m[2]}s`) : summary;
};
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

/** Adds an Antigravity CLI provider. Only the mode and model are chosen here; the command is always `agy`. */
function ConnectCli({ api, onAdded, onCancel }: { api: Api; onAdded: (p: Provider) => void; onCancel?: () => void }) {
  const [mode, setMode] = useState<'login' | 'adc' | 'claude'>('login');
  const [model, setModel] = useState('');
  const [ack, setAck] = useState(false);
  const [act, setAct] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const add = async () => {
    setBusy(true);
    if (mode === 'claude') {
      const r = await api.providers.add({ label: act ? 'Claude CLI (can edit, asks first)' : 'Claude CLI (signed in)', kind: 'claude-code', target: JSON.stringify({ command: 'claude', loginTermsAcknowledged: ack, ...(act ? { agentMode: 'act' } : {}), ...(model.trim() ? { model: model.trim() } : {}) }), billing: 'quota', privacy: 'hosted-private' });
      setBusy(false);
      if (r.ok) onAdded(r.data);
      else setError(r.message);
      return;
    }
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
        <select value={mode} onChange={(e) => setMode(e.target.value as 'login' | 'adc' | 'claude')}>
          <option value="claude">Claude CLI (sign in with Anthropic)</option>
          <option value="login">Google account (plan quota)</option>
          <option value="adc">Google Cloud credentials (billed to the project)</option>
        </select>
      </label>
      <label className="field">
        <span>Model (optional)</span>
        <input value={model} onChange={(e) => setModel(e.target.value)} placeholder="CLI default" spellCheck={false} />
      </label>
      {mode === 'claude' && (
        <label className="check">
          <input type="checkbox" checked={act} onChange={(e) => setAct(e.target.checked)} />
          <span>Let it edit files and run commands. Orbyte asks you in a separate dialog before each one. A worktree is not a sandbox: an approved command can still reach the network and other files.</span>
        </label>
      )}
      {mode === 'claude' && (
        <label className="check">
          <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
          <span>I understand that using a claude.ai plan through a third-party app is a grey area in Anthropic's terms (an API key is the documented path), and that the claude CLI runs my own Claude settings and hooks.</span>
        </label>
      )}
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
        <Button type="submit" variant="primary" label="Connect" isDisabled={busy || ((mode === 'login' || mode === 'claude') && !ack)} />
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
    <>
    <div className="code-head">
      <span>diff</span>
      <CopyButton text={diff} />
    </div>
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
    </>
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
  const lines = patch.diff.split(String.fromCharCode(10));
  const adds = lines.filter((l) => l.startsWith('+') && !l.startsWith('+++')).length;
  const dels = lines.filter((l) => l.startsWith('-') && !l.startsWith('---')).length;
  return (
    <div className="msg-card" data-state={patch.state}>
      <div className="msg-card-head">
        <Icon name="fileCode" />
        <span className="msg-card-path" title={patch.path}>
          {patch.path}
        </span>
        <span className="diff-count" aria-label={`${adds} added, ${dels} removed`}>
          <span className="add">+{adds}</span> <span className="del">−{dels}</span>
        </span>
        <span className="chip" data-state={patch.state}>
          {pending ? (patch.baseHash ? 'Edit' : 'New file') : PATCH_STATE[patch.state]}
        </span>
      </div>
      <CodeBlock diff={patch.diff} label={`Proposed change to ${patch.path}`} />
      {pending && (
        <div className="msg-card-actions">
          <Button variant="secondary" label="Approve and write" icon={<Icon name="check" />} isDisabled={busy} onClick={() => onDecide('approve')} tooltip="Writes this file only if it has not changed since the patch was prepared. Runs nothing." />
          <Button variant="ghost" label="Reject" icon={<Icon name="x" />} isDisabled={busy} onClick={() => onDecide('reject')} />
        </div>
      )}
    </div>
  );
}

/** Asks the shell to open the Terminal and run `agy`, which does its own browser sign-in. Orbyte never sees the credentials. */
export const SIGN_IN_EVENT = 'orbyte:agy-sign-in';
/** The Terminal may not be mounted while the Assistant is shown, so the request is also remembered until it is. */
/** Usage a CLI reported on its last run. Shows only what the CLI exposes; plain text. */
function UsageLine({ usage, cli }: { usage?: UsageEvent; cli: 'claude' | 'agy' }) {
  if (!usage) return <p className="muted small composer-note">{cli === 'claude' ? 'Usage shows here after the first run.' : 'Token use shows here after a run; account limits are in the Usage card.'}</p>;
  const parts: Array<[string, string]> = [];
  if (usage.fiveHour) parts.push([`5h ${Math.round(usage.fiveHour.used * 100)}%`, reset(usage.fiveHour.resetsAt)]);
  if (usage.sevenDay) parts.push([`Week ${Math.round(usage.sevenDay.used * 100)}%`, reset(usage.sevenDay.resetsAt)]);
  if (usage.contextTokens !== undefined) {
    parts.push([usage.contextWindow ? `Context ${kfmt(usage.contextTokens)} / ${kfmt(usage.contextWindow)} (${Math.max(1, Math.round((usage.contextTokens / usage.contextWindow) * 100))}%)` : `Context ${kfmt(usage.contextTokens)}`, '']);
  } else if (usage.inputTokens !== undefined) {
    parts.push([`Last run ${kfmt(usage.inputTokens)} in / ${kfmt(usage.outputTokens ?? 0)} out`, '']);
  }
  if (!parts.length) return null;
  return (
    <p className="muted small composer-note usage-line" aria-label="Usage">
      {parts.map(([t, title], i) => (
        <span key={t} title={title || undefined}>
          {i > 0 ? ' · ' : ''}
          {t}
        </span>
      ))}
    </p>
  );
}

export const signInRequest: { pending: boolean; cmd: string } = { pending: false, cmd: 'agy' };
/** Only these two fixed commands can ever be typed into the Terminal by a sign-in request. */
const requestSignIn = (cmd: 'agy' | 'claude auth login') => {
  signInRequest.pending = true;
  signInRequest.cmd = cmd;
  window.dispatchEvent(new Event(SIGN_IN_EVENT));
};
/** Resumes a Claude Code session in the Terminal. Only a UUID gets through, so the typed line is always "claude --resume <uuid>". */
export const requestResume = (sessionId: string): boolean => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)) return false;
  signInRequest.pending = true;
  signInRequest.cmd = `claude --resume ${sessionId}`;
  window.dispatchEvent(new Event(SIGN_IN_EVENT));
  return true;
};
function isLoginCli(p: Provider | null): boolean {
  if (p?.kind === 'claude-code') return true;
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
  /** The latest code or command a running task is writing, shown live in place of the placeholder lines. */
  const [live, setLive] = useState<Record<string, { title: string; code: string }>>({});
  const [usage, setUsage] = useState<Partial<Record<'claude' | 'agy', UsageEvent>>>(() => {
    try {
      const raw = JSON.parse(localStorage.getItem('orbyte:usage') ?? '{}') as unknown;
      return raw && typeof raw === 'object' ? (raw as Partial<Record<'claude' | 'agy', UsageEvent>>) : {};
    } catch {
      return {};
    }
  });
  const [agyDay, setAgyDay] = useState<DayTotals>(() => {
    const today = new Date().toDateString();
    try {
      const raw = JSON.parse(localStorage.getItem('orbyte:usage-agy') ?? 'null') as DayTotals | null;
      if (raw && raw.day === today && typeof raw.runs === 'number') return raw;
    } catch {
      /* fall through to an empty day */
    }
    return { day: today, inTokens: 0, outTokens: 0, runs: 0 };
  });
  const [tasks, setTasks] = useState<TaskRun[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [chatQuery, setChatQuery] = useState(''); // chat layout: filters the conversation list
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const hasFolder = Boolean(context.project);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [providerId, setProviderId] = useState('');
  const [prompt, setPrompt] = useState('');
  // Images and videos attached to the next message (videos are already reduced to still frames).
  const [attached, setAttached] = useState<Attached[]>([]);
  const [attaching, setAttaching] = useState(0);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const attachedRef = useRef<Attached[]>([]);
  attachedRef.current = attached;
  // Dictation: text already in the box stays; the live fragment follows it until it is final.
  const dictBase = useRef('');
  const dictOrig = useRef('');
  const dictShown = useRef('');
  const dictation = useDictation(api.voice, api.events, (kind, text) => {
    if (kind === 'refined') {
      // The accurate pass replaces the live text, unless the user has edited the box since.
      const sep = dictOrig.current && !/\s$/.test(dictOrig.current) ? ' ' : '';
      const next = (dictOrig.current + sep + text).slice(0, 8000);
      const shown = dictShown.current;
      setPrompt((cur) => (cur === shown ? next : cur));
      return;
    }
    const sep = dictBase.current && !/\s$/.test(dictBase.current) ? ' ' : '';
    const next = dictBase.current + sep + text;
    if (kind === 'final') dictBase.current = next + ' ';
    dictShown.current = next.slice(0, 8000);
    setPrompt(dictShown.current);
  });
  const [optsOpen, setOptsOpen] = useState(false);
  const [runModel, setRunModel] = useState('');
  const [runEffort, setRunEffort] = useState('');
  const [autonomous, setAutonomous] = useState(false);
  const [undoNote, setUndoNote] = useState<string | null>(null);
  const [skillList, setSkillList] = useState<SkillList | null>(null);
  const [skillsOpen, setSkillsOpen] = useState(false);
  const loadSkills = useCallback(() => {
    void api.skills?.list().then((r) => {
      if (r.ok) setSkillList(r.data);
    }).catch(() => undefined);
  }, [api]);
  useEffect(() => {
    loadSkills();
  }, [loadSkills]);
  const toggleSkill = async (sc: 'machine' | 'project', name: string, enabled: boolean) => {
    const r = await api.skills?.setEnabled({ scope: sc, name, enabled });
    if (r?.ok) setSkillList(r.data);
  };
  const [connecting, setConnecting] = useState(false);
  const [histOpen, setHistOpen] = useState(false);
  const [histQuery, setHistQuery] = useState('');
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameText, setRenameText] = useState('');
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
      if ((p.kind !== 'agent-cli' && p.kind !== 'claude-code') || !p.enabled || seen.has(key)) return false;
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

  // Chat layout's folder tree: it can ask this pane (the one for its own folder) to show a chat or start a fresh one,
  // and tells every pane when a chat was deleted so one showing it goes back to the empty state.
  const myProjectId = useProjectId();
  useEffect(() => {
    const onOpen = (e: Event) => {
      const d = (e as CustomEvent<OpenChatDetail>).detail;
      if (d.projectId === myProjectId) setOpen(d.taskId);
    };
    const onDeleted = (e: Event) => {
      const id = (e as CustomEvent<{ taskId: string }>).detail.taskId;
      setOpen((cur) => (cur === id ? null : cur));
      void refresh();
    };
    const onInsert = (e: Event) => {
      const d = (e as CustomEvent<{ projectId: string; text: string }>).detail;
      if (d.projectId !== myProjectId) return;
      setPrompt((cur) => (cur && !/\s$/.test(cur) ? `${cur} ${d.text} ` : `${cur}${d.text} `).slice(0, 8000));
      requestAnimationFrame(() => [...document.querySelectorAll<HTMLTextAreaElement>('#asst-prompt')].find((el) => el.offsetParent !== null)?.focus());
    };
    window.addEventListener(OPEN_CHAT_EVENT, onOpen);
    window.addEventListener(CHAT_DELETED_EVENT, onDeleted);
    window.addEventListener(INSERT_PROMPT_EVENT, onInsert);
    return () => {
      window.removeEventListener(INSERT_PROMPT_EVENT, onInsert);
      window.removeEventListener(OPEN_CHAT_EVENT, onOpen);
      window.removeEventListener(CHAT_DELETED_EVENT, onDeleted);
    };
  }, [myProjectId, refresh]);

  // Live steps pushed by the main process while the CLI works. Plain text only; the last few are kept per task.
  useEffect(
    () =>
      api.events?.on('tasks:progress', (e) => {
        if (e.code) setLive((m) => ({ ...m, [e.taskId]: { title: e.text, code: e.code ?? '' } }));
        if (e.partial) return;
        setSteps((m) => {
          const cur = m[e.taskId] ?? [];
          return cur[cur.length - 1] === e.text ? m : { ...m, [e.taskId]: [...cur, e.text].slice(-8) };
        });
      }),
    [api],
  );

  // Usage the CLIs report after each run (limits are account-wide, so the latest report wins). Kept across restarts.
  useEffect(
    () =>
      api.events?.on('tasks:usage', (u) => {
        if (u.cli === 'agy' && u.inputTokens !== undefined) {
          setAgyDay((d) => {
            const today = new Date().toDateString();
            const base = d.day === today ? d : { day: today, inTokens: 0, outTokens: 0, runs: 0 };
            const next = { day: today, inTokens: base.inTokens + u.inputTokens!, outTokens: base.outTokens + (u.outputTokens ?? 0), runs: base.runs + 1 };
            try {
              localStorage.setItem('orbyte:usage-agy', JSON.stringify(next));
            } catch {
              /* storage is optional */
            }
            return next;
          });
        }
        setUsage((m) => {
          const next = { ...m, [u.cli]: { ...m[u.cli], ...u, fiveHour: u.fiveHour ?? m[u.cli]?.fiveHour, sevenDay: u.sevenDay ?? m[u.cli]?.sevenDay } };
          try {
            localStorage.setItem('orbyte:usage', JSON.stringify(next));
          } catch {
            /* storage is optional */
          }
          return next;
        });
      }),
    [api],
  );

  const active = tasks?.find((t) => OPEN.includes(t.status)) ?? null;
  const openTask = tasks?.find((t) => t.id === open) ?? null;
  const selected = providers.find((p) => p.id === providerId) ?? null;
  const actMode = (() => {
    if (selected?.kind !== 'claude-code') return false;
    try {
      return (JSON.parse(selected.target) as { agentMode?: unknown }).agentMode === 'act';
    } catch {
      return false;
    }
  })();
  // A model picked for another provider (e.g. a Claude ID left over after switching to Antigravity) must not be sent.
  const modelList = selected?.kind === 'claude-code' ? CLAUDE_MODELS : MODELS;
  const model = modelList.some(([v]) => v === runModel) ? runModel : '';
  // Antigravity's Gemini/GPT-OSS slugs already carry the effort (-low/-medium/-high); --effort would conflict.
  const effortFixed = selected?.kind !== 'claude-code' && /-(low|medium|high)$/.test(model);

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

  const canSee = (p: Provider | null) => p?.kind === 'claude-code' || p?.kind === 'agent-cli';
  const frameCount = attached.reduce((n, a) => n + a.items.length, 0);
  const addFiles = async (files: File[]) => {
    if (!files.length) return;
    setAttachError(null);
    setAttaching((n) => n + files.length);
    const problems: string[] = [];
    for (const f of files) {
      try {
        const used = attachedRef.current.reduce((n, a) => n + a.items.length, 0);
        const a = await prepareFile(f, used);
        attachedRef.current = [...attachedRef.current, a];
        setAttached(attachedRef.current);
      } catch (e) {
        problems.push(e instanceof Error ? e.message : 'Could not attach the file');
      } finally {
        setAttaching((n) => n - 1);
      }
    }
    if (problems.length) setAttachError(problems.join(' '));
  };
  const removeAttached = (id: string) => {
    attachedRef.current = attachedRef.current.filter((a) => a.id !== id);
    setAttached(attachedRef.current);
    setAttachError(null);
  };

  const runTask = async () => {
    setBusy(true);
    const sent = attached.flatMap((a) => a.items);
    const text = prompt.trim() || (attached.some((a) => a.kind === 'video') ? 'Look at the attached video and tell me what you see and how to fix or improve it.' : 'Look at the attached image(s) and tell me what you see and how to fix or improve it.');
    const r = await api.tasks.run({ providerId, prompt: text, ...(sent.length ? { attachments: sent } : {}), ...(open && openTask ? { taskId: open } : {}), ...(model ? { model } : {}), ...(runEffort && !effortFixed ? { effort: runEffort as (typeof EFFORTS)[number] } : {}), ...(autonomous ? { autonomous: true } : {}) });
    setBusy(false);
    setUndoNote(null);
    setError(r.ok ? null : r.message);
    if (r.ok) {
      setPrompt('');
      attachedRef.current = [];
      setAttached([]);
      setAttachError(null);
      setOpen(r.data.id);
    }
    await refresh();
  };

  const undoRun = async (taskId: string) => {
    setBusy(true);
    const r = await api.tasks.undo({ taskId });
    setBusy(false);
    setError(r.ok ? null : r.message);
    setUndoNote(r.ok ? `Undone ${r.data.undone} change${r.data.undone === 1 ? '' : 's'}${r.data.skipped ? `, left ${r.data.skipped} you edited since` : ''}.` : null);
    await refresh();
    await loadDetail(taskId);
  };

  const cancelTask = async (taskId: string) => {
    const r = await api.tasks.cancel({ taskId });
    setError(r.ok ? (r.data.cancelled ? null : 'That task was not running, so there was nothing to cancel.') : r.message);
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

  // Undo is offered while the newest applied change has not been followed by an undo.
  const canUndo = (ev: AgentEvent[]) => {
    const lastApplied = ev.map((e) => e.type).lastIndexOf('patch.applied');
    return lastApplied > ev.map((e) => e.type).lastIndexOf('task.undone');
  };
  const titleOf = (t: TaskRun) => t.title || `Task ${short(t.id)}`;
  const commitRename = async () => {
    const id = renaming;
    const text = renameText.trim();
    setRenaming(null);
    if (!id || !text) return;
    const r = await api.tasks.rename({ taskId: id, title: text });
    setError(r.ok ? null : r.message);
    await refresh();
  };
  const shownHistory = (tasks ?? []).filter((t) => titleOf(t).toLowerCase().includes(histQuery.trim().toLowerCase()));

  const showConnect = providers.length === 0 || connecting;
  const chat = detail && detail.taskId === open ? detail : null;

  // Tell the workspace when a patch lands on disk, once per patch, so the Explorer and Editor show it.
  const appliedSeen = useRef(new Set<string>());
  const onApplied = context.onApplied;
  const onRunning = context.onRunning;
  const working = !!active;
  useEffect(() => {
    onRunning?.(working);
    return () => onRunning?.(false);
  }, [working, onRunning]);
  useEffect(() => {
    for (const p of chat?.artifacts ?? []) {
      if (p.state === 'applied' && !appliedSeen.current.has(p.id)) {
        appliedSeen.current.add(p.id);
        onApplied?.(p.path);
      }
    }
  }, [chat, onApplied]);
  // The chat as turns: each prompt (first message or follow-up) with the replies that came after it.
  const turns: Array<{ asked: string; replies: string[] }> = [];
  for (const e of chat?.events ?? []) {
    if (e.type === 'task.created' || e.type === 'user.message') turns.push({ asked: str(payload(e).prompt), replies: [] });
    else if (e.type === 'model.response') {
      const m = str(payload(e).message);
      if (m) (turns[turns.length - 1] ?? turns[turns.push({ asked: '', replies: [] }) - 1]!).replies.push(m);
    }
  }
  const replies = turns[turns.length - 1]?.replies ?? [];
  const failures = chat ? chat.events.filter((e) => e.type === 'error' || e.type === 'patch.failed') : [];
  const runs = chat ? chat.events.filter((e) => e.type === 'provider.run') : [];
  const supplied = chat ? chat.events.filter((e) => e.type === 'context.supplied') : [];
  const pendingIds = new Set(pending.map((p) => p.patch.id));
  // Orbyte cannot ask agy whether it is signed in, so Sign in is offered only on evidence that it is not:
  // a failure in the open chat, or the most recently finished task having failed.
  const lastDone = (tasks ?? []).filter((t) => t.status === 'completed' || t.status === 'failed').sort((a, b) => b.updatedAt - a.updatedAt)[0];
  // A later reply clears an earlier failure: once the CLI answered, it is evidently signed in.
  const evs = chat?.events ?? [];
  const lastFail = evs.reduce((n, e, i) => (e.type === 'error' || e.type === 'patch.failed' ? i : n), -1);
  const lastReply = evs.reduce((n, e, i) => (e.type === 'model.response' ? i : n), -1);
  const showSignIn = isLoginCli(selected) && (lastFail > lastReply || (!chat && lastDone?.status === 'failed'));

  const providerSelect = (id: string) =>
    providers.length > 0 && (
      <label className="pill-select">
        <span className="visually-hidden">Provider</span>
        <Icon name="bot" />
        <select id={id} value={providerId} onChange={(e) => setProviderId(e.target.value)}>
          {providers.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label.replace(/\s*\(signed in\)/i, '')}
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
            <button type="button" className="icon-btn ghost" aria-label="Chat history" title="Chat history" aria-expanded={histOpen} onClick={() => setHistOpen((v) => !v)}>
              <Icon name="history" />
            </button>
            <button type="button" className="icon-btn ghost asst-new" aria-label="Start a new chat" title="New chat" onClick={() => setOpen(null)}>
              <Icon name="pencil" />
            </button>
            <button type="button" className="icon-btn ghost" aria-label="Add provider" title="Add provider" onClick={() => setConnecting(true)}>
              <Icon name="plus" />
            </button>
          </span>
          {histOpen && (
            <div className="hist-menu" role="dialog" aria-label="Chat history" onKeyDown={(e) => e.key === 'Escape' && setHistOpen(false)}>
              <input
                className="hist-search"
                type="search"
                placeholder="Search chats"
                aria-label="Search chats"
                autoFocus
                value={histQuery}
                onChange={(e) => setHistQuery(e.target.value)}
              />
              {shownHistory.length === 0 ? (
                <p className="muted small hist-empty">{tasks && tasks.length > 0 ? 'No chats match.' : 'No chats yet.'}</p>
              ) : (
                <ul className="hist-list">
                  {shownHistory.map((t) => {
                    const isOpen = OPEN.includes(t.status);
                    return (
                      <li key={t.id} className="hist-item" aria-current={open === t.id ? 'true' : undefined}>
                        {renaming === t.id ? (
                          <input
                            className="hist-rename"
                            aria-label="Chat title"
                            autoFocus
                            maxLength={120}
                            value={renameText}
                            onChange={(e) => setRenameText(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') void commitRename();
                              if (e.key === 'Escape') {
                                e.stopPropagation();
                                setRenaming(null);
                              }
                            }}
                            onBlur={() => void commitRename()}
                          />
                        ) : (
                          <button
                            type="button"
                            className="hist-open"
                            onClick={() => {
                              setOpen(t.id);
                              setHistOpen(false);
                            }}
                          >
                            <span className="hist-title">{titleOf(t)}</span>
                            <span className="muted small">
                              {when(t.createdAt)} · {statusLabel(t.status)}
                            </span>
                          </button>
                        )}
                        <button
                          type="button"
                          className="icon-btn ghost"
                          aria-label={`Rename ${titleOf(t)}`}
                          title="Rename"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => {
                            setRenaming(t.id);
                            setRenameText(titleOf(t));
                          }}
                        >
                          <Icon name="pencil" />
                        </button>
                        <button
                          type="button"
                          className="icon-btn ghost"
                          disabled={busy || isOpen}
                          aria-label={confirmDelete === t.id ? `Confirm delete ${titleOf(t)}` : `Delete ${titleOf(t)}`}
                          title={isOpen ? 'Cancel the task before deleting it' : confirmDelete === t.id ? 'Click again to delete this chat and its history' : 'Delete this chat and its history'}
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
            </div>
          )}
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
              <p className="muted">Describe a change below. {actMode ? 'This assistant can edit files and run commands, and asks you before each one.' : 'Edits come back as patches you approve before anything is written.'}</p>
            </div>
          )}

          {open && !chat && <p className="muted">Loading…</p>}

          {chat && openTask && (
            <>
              {turns.slice(0, -1).map((t, i) => (
                <Fragment key={i}>
                  <div className="msg msg-user">
                    <span className="avatar user" aria-hidden="true">
                      <Icon name="user" />
                    </span>
                    <p className="bubble">{t.asked || <span className="muted">Prompt not recorded for this task.</span>}</p>
                  </div>
                  {t.replies.length > 0 && (
                    <div className="msg msg-assistant">
                      <span className="avatar" aria-hidden="true">
                        <Icon name="logo" />
                      </span>
                      <div className="msg-body">
                        {t.replies.map((m, j) => (
                          <p key={j} className="msg-text">
                            {m}
                          </p>
                        ))}
                      </div>
                    </div>
                  )}
                </Fragment>
              ))}
              <div className="msg msg-user">
                <span className="avatar user" aria-hidden="true">
                  <Icon name="user" />
                </span>
                <p className="bubble">{turns[turns.length - 1]?.asked || <span className="muted">Prompt not recorded for this task.</span>}</p>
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
                      {took(e.summary)}
                    </p>
                  ))}
                  {OPEN.includes(openTask.status) && replies.length === 0 && chat.artifacts.length === 0 && <div className="muted typing" aria-live="polite"><p><span className="think-dots" aria-hidden="true"><i /><i /><i /></span> Working with {selected?.label ?? "the assistant"}… <Elapsed since={openTask.createdAt} /> <button type="button" className="link-btn" onClick={() => void cancelTask(openTask.id)}>Cancel</button></p>{live[openTask.id] ? <div className="live-code" aria-label="Code being written"><div className="live-code-head">{live[openTask.id]?.title}</div><pre ref={(el) => { if (el) el.scrollTop = el.scrollHeight; }}>{live[openTask.id]?.code}</pre></div> : <div className="skeleton" aria-hidden="true"><i /><i /><i /></div>}{visibleSteps(steps[openTask.id]).length > 0 && <ul className="agent-steps" aria-label="Agent steps">{visibleSteps(steps[openTask.id]).map((t, i, all) => <li key={i} className={i === all.length - 1 ? 'current' : undefined}>{t}</li>)}</ul>}</div>}
                  {openTask.status === 'completed' && replies.length === 0 && chat.artifacts.length === 0 && failures.length === 0 && <p className="muted">The assistant finished without a reply or a change.</p>}
                  {runs.map((e) => (
                    <p key={e.id} className="muted small">
                      {took(e.summary)}
                    </p>
                  ))}
                  {supplied.map((e) => {
                    const pl = payload(e) as { parts?: { name: string; chars: number }[]; dropped?: string[]; flags?: string[]; handoffFrom?: string | null };
                    return (
                      <details key={e.id} className="muted small" data-testid="context-sent">
                        <summary>Context sent: {(pl.parts ?? []).map((x) => x.name).join(', ') || 'nothing'}</summary>
                        <p>
                          {(pl.parts ?? []).map((x) => `${x.name} (${x.chars} characters)`).join(', ')}
                          {pl.handoffFrom ? ' · includes a handoff from the previous chat' : ''}
                          {pl.dropped?.length ? ` · left out for space: ${pl.dropped.join(', ')}` : ''}
                          {pl.flags?.length ? ` · ${pl.flags.join('; ')}` : ''}
                        </p>
                      </details>
                    );
                  })}
                </div>
              </div>
            </>
          )}
        </div>

        {!hasFolder && (
          <p className="composer-notice" role="status">
            No folder is open, so the agent has nothing to work on. Use File &gt; Open Folder first.
          </p>
        )}
        <form
          className="composer"
          aria-label={open ? 'Follow-up' : 'New task'}
          onSubmit={(e) => {
            e.preventDefault();
            if (!hasFolder) {
              setError('Open a folder first (File > Open Folder). The agent works inside a folder, so Send does nothing without one.');
              return;
            }
            if (!active && (prompt.trim() || attached.length) && providerId && !attaching) void runTask();
          }}
          onDragOver={(e) => {
            if (canSee(selected) && e.dataTransfer.types.includes('Files')) {
              e.preventDefault();
              setDragging(true);
            }
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            setDragging(false);
            if (!e.dataTransfer.files.length) return;
            e.preventDefault();
            if (canSee(selected)) void addFiles([...e.dataTransfer.files]);
          }}
          data-dragging={dragging || undefined}
        >
          <ComposerTop />
          <div className="composer-box">
          <label className="visually-hidden" htmlFor="asst-prompt">
            Task
          </label>
          {dictation.listening && (
            <div className="voice-strip" role="status" aria-label="Listening">
              <VoiceWave level={dictation.level} />
              <span className="muted small">Listening… tap the mic to stop</span>
            </div>
          )}
          <textarea
            id="asst-prompt"
            ref={(el) => { if (el && dictation.listening) el.scrollTop = el.scrollHeight; }}
            value={prompt}
            maxLength={8000}
            rows={2}
            disabled={providers.length === 0}
            onChange={(e) => setPrompt(e.target.value)}
            onPaste={(e) => {
              const files = [...e.clipboardData.files].filter((f) => f.type.startsWith('image/') || f.type.startsWith('video/'));
              if (files.length && canSee(selected)) {
                e.preventDefault();
                void addFiles(files);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
            placeholder={providers.length === 0 ? 'Connect a provider to start.' : 'Ask anything, @file to mention. Enter to send, Shift+Enter for a new line.'}
          />
          {(attached.length > 0 || attaching > 0) && (
            <ul className="attach-chips" aria-label="Attachments">
              {attached.map((a) => (
                <li key={a.id} className="attach-chip" title={a.kind === 'video' ? `${a.name}: ${a.items.length} frames (no sound)` : a.name}>
                  <img src={a.thumb} alt="" />
                  <span className="attach-name small">{a.name}</span>
                  {a.kind === 'video' && <span className="attach-badge small">{a.items.length} {a.items.length === 1 ? 'frame' : 'frames'}</span>}
                  <button type="button" className="icon-btn" aria-label={`Remove ${a.name}`} onClick={() => removeAttached(a.id)}>
                    <Icon name="x" />
                  </button>
                </li>
              ))}
              {attaching > 0 && (
                <li className="attach-chip muted small" role="status">
                  Preparing…
                </li>
              )}
            </ul>
          )}
          {attachError && (
            <p className="composer-note" role="alert">
              {attachError}
            </p>
          )}
          {attached.length > 0 && !canSee(selected) && (
            <p className="composer-note" role="alert">
              {selected?.label ?? 'This provider'} cannot view images. Pick Claude Code or Antigravity to send them.
            </p>
          )}
          <div className="composer-bar">
            <input
              ref={fileInput}
              type="file"
              accept="image/*,video/*"
              multiple
              hidden
              aria-label="Attach images or videos"
              onChange={(e) => {
                const files = [...(e.target.files ?? [])];
                e.target.value = '';
                void addFiles(files);
              }}
            />
            <button
              type="button"
              className="icon-btn composer-plus"
              aria-label="Attach images or videos"
              title={canSee(selected) ? `Attach images or videos (up to ${MAX_ITEMS} pictures; a video is sent as still frames, without sound). You can also paste or drop them.` : 'This provider cannot view images. Pick Claude Code or Antigravity.'}
              disabled={providers.length === 0 || !canSee(selected) || frameCount >= MAX_ITEMS}
              onClick={() => fileInput.current?.click()}
            >
              <Icon name="plus" />
            </button>
            {providerSelect('provider-composer')}
            {isLoginCli(selected) && (
              <>
                <label className="pill-select" title="Model for this run">
                <select aria-label="Model" value={model} onChange={(e) => setRunModel(e.target.value)}>
                  <option value="">Default model</option>
                  {modelList.map(([v, l]) => (
                    <option key={v} value={v}>{l}</option>
                  ))}
                </select>
                <Icon name="chevronDown" />
                </label>
              </>
            )}
            {showSignIn && (
              <Button variant="ghost" label="Sign in" icon={<Icon name="terminal" />} onClick={() => requestSignIn(selected?.kind === 'claude-code' ? 'claude auth login' : 'agy')} tooltip={selected?.kind === 'claude-code' ? 'Opens the Terminal and runs claude auth login, which signs you in through your browser' : 'Opens the Terminal and runs agy, which signs you in through your browser'} />
            )}
            <span className="opts-anchor">
              <button type="button" className="pill-select skills-chip" aria-haspopup="dialog" aria-expanded={optsOpen} title="Effort, approval mode and skills" onClick={() => setOptsOpen((o) => !o)}>
                <Icon name="settings" />
                <span>Options{autonomous ? ' · Auto' : ''}</span>
              </button>
              {optsOpen && (
                <div className="opts-pop" role="dialog" aria-label="Options" onKeyDown={(e) => { if (e.key === 'Escape') setOptsOpen(false); }}>
                {isLoginCli(selected) && !effortFixed && (
                <label className="pill-select" title="Reasoning effort for this run">
                <select aria-label="Effort" value={runEffort} onChange={(e) => setRunEffort(e.target.value)}>
                  <option value="">Default effort</option>
                  {EFFORTS.map((v) => (
                    <option key={v} value={v}>{v}</option>
                  ))}
                </select>
                <Icon name="chevronDown" />
                </label>
                )}
            <label className="pill-select" title="Approval-first asks before every change. Autonomous applies safe file changes by itself within limits; sensitive files, commands and network always ask.">
              <select aria-label="Mode" value={autonomous ? 'auto' : 'ask'} onChange={(e) => setAutonomous(e.target.value === 'auto')}>
                <option value="ask">Ask first</option>
                <option value="auto">Autonomous</option>
              </select>
              <Icon name="chevronDown" />
            </label>
            <span className="skills-anchor">
              <button type="button" className="pill-select skills-chip" aria-haspopup="dialog" aria-expanded={skillsOpen} title="Skills the assistant can use" onClick={() => { setSkillsOpen((o) => !o); loadSkills(); }}>
                <Icon name="puzzle" />
                <span>Skills{skillList && skillList.skills.some((k) => k.enabled) ? ` · ${skillList.skills.filter((k) => k.enabled).length}` : ''}</span>
              </button>
              {skillsOpen && (
                <div className="skills-pop" role="dialog" aria-label="Skills" onKeyDown={(e) => { if (e.key === 'Escape') setSkillsOpen(false); }}>
                  {skillList?.skills.length ? (
                    <>
                      <ul className="skills-pop-list">
                        {skillList.skills.map((k) => (
                          <li key={`${k.scope}/${k.name}`} title={k.state === 'modified' ? 'Changed on disk: cannot be enabled' : k.description || undefined}>
                            <span className="skills-pop-name">
                              <strong className="small">{k.name}</strong>
                              <span className="small muted">{k.state === 'modified' ? 'Changed on disk: cannot be enabled' : k.description || (k.scope === 'project' ? 'This project' : 'This computer')}</span>
                            </span>
                            <button type="button" role="switch" className="switch" aria-checked={k.enabled} aria-label={`${k.enabled ? 'Disable' : 'Enable'} ${k.name}`} disabled={!k.enabled && k.state === 'modified'} onClick={() => void toggleSkill(k.scope, k.name, !k.enabled)} />
                          </li>
                        ))}
                      </ul>
                    </>
                  ) : (
                    <p className="small muted skills-pop-note">No skills yet. Add some from the Skills panel in the left rail.</p>
                  )}
                </div>
              )}
            </span>
                </div>
              )}
            </span>
            {selected?.quotaNotice && (
              <span className="composer-info" tabIndex={0} role="img" aria-label={selected.quotaNotice} title={selected.quotaNotice}>
                <Icon name="info" />
              </span>
            )}
            <span className="composer-spacer" />
            <button type="button" className="pill-select mode-pill" aria-label="Approval mode" aria-pressed={autonomous} title={autonomous ? 'Autonomous: safe file changes apply by themselves; sensitive files, commands and network still ask. Click for Ask first.' : 'Ask first: every change waits for your approval. Click for Autonomous.'} onClick={() => setAutonomous(!autonomous)}>
              <Icon name={autonomous ? 'zap' : 'shield'} />
              <span>{autonomous ? 'Autonomous' : 'Ask first'}</span>
            </button>
            {api.voice && (
              <button
                type="button"
                className={`icon-btn${dictation.listening ? ' recording' : ''}`}
                aria-label={dictation.listening ? 'Stop dictation' : 'Dictate'}
                aria-pressed={dictation.listening}
                title={dictation.listening ? 'Stop dictation (microphone is on)' : dictation.refining ? 'Improving the transcript…' : 'Dictate (on-device speech recognition)'}
                disabled={dictation.busy || providers.length === 0}
                onClick={() => {
                  if (!dictation.listening) dictBase.current = dictOrig.current = prompt;
                  dictation.toggle();
                }}
              >
                <Icon name="mic" />
              </button>
            )}
            {active ? (
              <Button variant="secondary" label={`Cancel task ${short(active.id)}`} icon={<Icon name="square" />} onClick={() => void cancelTask(active.id)} />
            ) : (
              <button type="submit" className="icon-btn primary send" aria-label="Run" title="Run" disabled={busy || (!prompt.trim() && !attached.length) || !providerId || attaching > 0 || (attached.length > 0 && !canSee(selected))}>
                <Icon name="send" />
              </button>
            )}
          </div>
          </div>
          <DictationNotes dictation={dictation} />
          <UsageLine usage={usage[selected?.kind === 'claude-code' ? 'claude' : 'agy']} cli={selected?.kind === 'claude-code' ? 'claude' : 'agy'} />
          {open && !active && chat && canUndo(chat.events) && (
            <p className="muted small composer-note">
              <Button variant="ghost" label="Undo this run" onClick={() => void undoRun(open)} isDisabled={busy} tooltip="Reverts this chat's applied changes, newest first. Files you edited since are left alone." />
              {undoNote ? ` ${undoNote}` : ''}
            </p>
          )}
        </form>
      </div>

      <aside className="asst-side" aria-label="Context">
        <Button variant="primary" width="100%" label="New Chat" icon={<Icon name="plus" />} onClick={() => setOpen(null)} />
        {/* Chat layout only (hidden by CSS in the IDE layout): search the conversations, start a new one. */}
        <div className="side-search">
          <Icon name="search" />
          <input type="search" value={chatQuery} onChange={(e) => setChatQuery(e.target.value)} placeholder="Search conversations…" aria-label="Search conversations" />
          <button type="button" className="icon-btn ghost" aria-label="New chat" title="New chat" onClick={() => setOpen(null)}>
            <Icon name="plus" />
          </button>
        </div>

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
              <li key={t.name} className="tool-row" title={`${t.note}. Fixed by the safety policy.`}>
                <Icon name={t.icon} />
                <span>{t.name}</span>
                <span className="tool-state" data-on={t.on}>
                  {t.on ? 'Allowed' : actMode && (t.name === 'Run command' || t.name === 'Run tests') ? 'Asks first' : 'Not available yet'}
                </span>
              </li>
            ))}
          </ul>
        </section>

        <section className="card side-card" aria-labelledby="approvals-h" data-empty={pending.length === 0 ? '' : undefined}>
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
          {/* Chat layout: every open folder with only its own chats. The flat list below is for the other layouts. */}
          <ChatTree openId={open} query={chatQuery} />
          <div className="hist-flat">
          {tasks === null ? (
            <p className="muted small">Loading…</p>
          ) : tasks.length === 0 ? (
            <p className="muted small">No agent tasks yet.</p>
          ) : (
            <ul className="side-list">
              {tasks.filter((t) => !chatQuery.trim() || titleOf(t).toLowerCase().includes(chatQuery.trim().toLowerCase())).map((t) => {
                const isOpen = OPEN.includes(t.status);
                return (
                  <li key={t.id} className="history-row" aria-current={open === t.id ? 'true' : undefined}>
                    <button type="button" className="side-item" onClick={() => setOpen(t.id)} title={when(t.createdAt)}>
                      <span className="task-status dot" data-status={t.status} aria-hidden="true" />
                      <span className="side-item-text">
                        {titleOf(t)}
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
          </div>
        </section>

        {/* Chat layout only (hidden by CSS elsewhere). */}
        <UsageMeters usage={usage} agyDay={agyDay} />
      </aside>
    </div>
  );
}

/** Antigravity-style header over the prompt box: where the agent runs and which project it works in. */
function ComposerTop() {
  const projects = useProjects();
  const myId = useProjectId();
  const folders = projects?.list.filter((p) => p.name !== null) ?? [];
  return (
    <div className="composer-top">
      <span className="composer-env" title="Agents run on this computer, inside the open folder">
        <Icon name="cpu" /> This Computer
      </span>
      {projects ? (
        <label className="composer-proj" title="Project the agent works in">
          <select aria-label="Project" value={folders.some((p) => p.id === myId) ? myId : ''} onChange={(e) => e.target.value && projects.select(e.target.value)}>
            {folders.some((p) => p.id === myId) ? null : <option value="">No Project</option>}
            {folders.map((p) => (
              <option key={p.id} value={p.id}>{projects.labelOf(p.id)}</option>
            ))}
          </select>
          <Icon name="chevronDown" />
        </label>
      ) : null}
    </div>
  );
}
