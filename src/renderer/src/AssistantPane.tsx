// Assistant (Phase 4), laid out as the "AI Assistant" mockup: a chat column (one chat = one task) and a
// Context column (current file, project, the fixed tool policy, approvals and chat history).
// Everything shown here (prompts, paths, diffs, messages) is rendered as text only. Approve/Reject/Delete go
// through the validated IPC contract; main decides what happens.
import { QueuedBanner, QueueRunButton, useQueuedRun } from './QueuedRun';
import { Button } from '@astryxdesign/core/Button';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useDictation } from './dictation';
import { RunTimeline } from './RunTimeline';
import { ContextSuggest } from './ContextSuggest';
import { PatchChecks, secondOpinionPrompt } from './PatchChecks';
import { downloadJson, exportFileName, MAX_IMPORT_BYTES, parseExport } from './chat-transfer';
import type { OrbyteBridge, UsageEvent } from '../../shared/ipc/api';
import type { AgentEvent, PatchArtifact, TaskRun } from '../../shared/schemas/agent';
import type { Provider } from '../../shared/schemas/providers';
import type { SkillList } from '../../shared/schemas/skills';
import { Icon, type IconName } from './icons';
import { DictationNotes, VoiceWave } from './DictationNotes';
import { MAX_ITEMS, prepareFile, type Attached } from './attach';
import { ChatTree } from './ChatTree';
import { UsageMeters, kfmt, reset, type DayTotals } from './UsageMeters';
import { diffBlocks } from '../../shared/diff-blocks';
import { setOpenChat } from './open-chat';
import { GO_PANE_EVENT, STEP_CHAT_EVENT } from './app-shortcuts';
import { Welcome } from './Welcome';
import { AgentSetup, CheckAgain, CopyCommand } from './AgentSetup';
import { autoRouteState, cliState, INSTALL, STATE_LABEL, usable, useToolStatus, type AgentCli } from './tool-status';
import { openSetup } from './sign-in';
import { openReview } from './review-diff';
import { activeEditorLabel, useActiveEditor } from './active-editor';

const INCLUDE_FILE_KEY = 'orbyte.includeOpenFile';
import { CLOSE_CHAT_EVENT, closeChatKeep } from './sidebar-layout';
import { CHAT_DELETED_EVENT, INSERT_PROMPT_EVENT, OPEN_CHAT_EVENT, SPEAK_LAST_EVENT, useProjects, type OpenChatDetail } from './projects-context';
import { useProjectId } from './project-api';
import { AGENT_NAME, agentKindOf, ProviderLogo, type AgentKind } from './provider-logos';
import { agentModelLabel, splitFences, turnsOf, type Turn } from './assistant-turns';
import { SideChat } from './SideChat';
import { compactionsOf, dividerSlots, lastReplyEventId, quoteOf, userEventId, type CompactionMark } from './chat-actions';
import { forkRows, isSideChat, loadForkLinks, loadSideChats, saveForkLink, saveSideChat } from './forks';
import { AGY_BASE_MODEL, AGY_EFFORTS, AGY_MODELS, slugHasEffort } from '../../shared/agy-models';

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

/** Ids from `agy models` (agy 1.5.25, 2026-12-08). The CLI stays the authority: an unknown id fails there with its own message. */
const MODELS = AGY_MODELS;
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
const OTHER_MODEL = '__other';
/** Reads text aloud with the browser's speech synthesis (Windows' installed voices, on this PC). Markdown is flattened. */
export function speakText(text: string): void {
  const synth = typeof window !== 'undefined' ? window.speechSynthesis : undefined;
  if (!synth) return;
  synth.cancel();
  const plain = (text || 'There is no answer to read yet.')
    .replace(/```[\s\S]*?```/g, ' (code) ')
    .replace(/[`*_#>|]/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1500);
  synth.speak(new SpeechSynthesisUtterance(plain));
}

/** Adds an Antigravity CLI provider. Only the mode and model are chosen here; the command is always `agy`. */
function ConnectCli({ api, onAdded, onCancel, initialMode = 'login' }: { api: Api; onAdded: (p: Provider) => void; onCancel?: () => void; initialMode?: 'login' | 'adc' | 'claude' }) {
  const [mode, setMode] = useState<'login' | 'adc' | 'claude'>(initialMode);
  useEffect(() => setMode(initialMode), [initialMode]);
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
        <ProviderLogo kind={mode === 'claude' ? 'claude-code' : 'agent-cli'} /> {mode === 'claude' ? 'Connect Claude Code' : 'Connect Antigravity CLI'}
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

const AGENT_CARDS: { kind: AgentKind; mode: 'login' | 'claude'; can: string; signIn: 'agy' | 'claude auth login' }[] = [
  { kind: 'claude-code', mode: 'claude', can: 'Plans, explains and edits across the whole project. Every change comes back as a patch you approve.', signIn: 'claude auth login' },
  { kind: 'agent-cli', mode: 'login', can: 'Fast frontend work with Gemini 4 Hydrogen. Edits also come back as patches you approve.', signIn: 'agy' },
];

/** Empty state when an agent is missing: one card per agent with its status, what it does and Sign in / Connect. */
function ConnectCards({ connected, chosen, onPick }: { connected: ReadonlySet<AgentKind>; chosen: 'login' | 'adc' | 'claude'; onPick: (mode: 'login' | 'claude') => void }) {
  const tools = useToolStatus();
  return (
    <ul className="agent-cards" aria-label="Agents">
      {AGENT_CARDS.map((c) => {
        const on = connected.has(c.kind);
        const cli: AgentCli = c.kind === 'claude-code' ? 'claude' : 'agy';
        const st = cliState(tools?.[cli]);
        return (
          <li key={c.kind} className="agent-card" data-connected={on || undefined} data-chosen={(chosen === c.mode || (c.mode === 'login' && chosen === 'adc')) || undefined}>
            <span className="agent-card-head">
              <ProviderLogo kind={c.kind} size="lg" />
              <span className="agent-card-name">{AGENT_NAME[c.kind]}</span>
              <span className="agent-card-status" data-on={on || undefined}>
                <span className="dot" aria-hidden="true" />
                {on ? 'Connected' : 'Not connected'}
              </span>
            </span>
            <span className="agent-card-tool small" data-state={st} data-testid={`card-tool-${cli}`}>
              {STATE_LABEL[st]}
              {tools?.[cli].installed && tools[cli].version ? ` · v${tools[cli].version}` : ''}
            </span>
            <span className="agent-card-can small">{c.can}</span>
            {st === 'missing' ? (
              <span className="agent-card-install">
                <span className="small">Not installed on this computer. Install it, then Check again:</span>
                <CopyCommand cmd={INSTALL[cli].commands[0]!.cmd} label={INSTALL[cli].commands[0]!.os} />
                <button type="button" className="link-btn small" onClick={openSetup}>Other systems and the official guide</button>
              </span>
            ) : null}
            <span className="agent-card-actions">
              {st === 'missing' ? (
                <CheckAgain />
              ) : st === 'ready' ? null : (
                <button type="button" className={st === 'signed-out' ? 'btn small primary' : 'btn small'} onClick={() => requestSignIn(c.signIn)} title={`Opens the Terminal and runs ${c.signIn}, which signs you in through your browser`}>
                  <Icon name="terminal" /> Sign in
                </button>
              )}
              {!on && (
                <button type="button" className="btn primary small" onClick={() => onPick(c.mode)} aria-label={`Connect ${AGENT_NAME[c.kind]}`}>
                  Connect
                </button>
              )}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/** Reply text with ``` fenced code shown as code blocks. Plain text only. */
function RichText({ text }: { text: string }) {
  const parts = splitFences(text);
  return (
    <>
      {parts.map((p, i) =>
        p.code ? (
          <div key={i} className="msg-code">
            <div className="code-head">
              <span>{p.lang || 'code'}</span>
              <CopyButton text={p.text} />
            </div>
            <pre className="msg-code-pre" tabIndex={0}>{p.text}</pre>
          </div>
        ) : (
          <p key={i} className="msg-text">
            {p.text.replace(/^\n+|\n+$/g, '')}
          </p>
        ),
      )}
    </>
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

function PatchCard({ patch, pending, busy, onDecide, onReview, checks }: { patch: PatchArtifact; pending: boolean; busy: boolean; onDecide: (d: 'approve' | 'reject', keep?: number[]) => void; onReview?: () => void; checks?: ReactNode }) {
  const lines = patch.diff.split(String.fromCharCode(10));
  // Per-change accept or skip: each run of changed lines is one block.
  const blocks = useMemo(() => {
    const out: string[][] = [];
    for (const { line, block } of diffBlocks(patch.diff)) if (block >= 0) (out[block] ??= []).push(line);
    return out;
  }, [patch.diff]);
  const [skip, setSkip] = useState<ReadonlySet<number>>(new Set());
  const kept = blocks.map((_, i) => i).filter((i) => !skip.has(i));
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
      {pending && blocks.length > 1 ? (
        <ol className="hunk-pick" aria-label="Changes in this edit">
          {blocks.map((b, i) => (
            <li key={i} data-skip={skip.has(i) ? '' : undefined}>
              <label>
                <input
                  type="checkbox"
                  checked={!skip.has(i)}
                  aria-label={`Keep change ${i + 1}`}
                  onChange={() =>
                    setSkip((cur) => {
                      const next = new Set(cur);
                      if (!next.delete(i)) next.add(i);
                      return next;
                    })
                  }
                />
                <span className="small">Change {i + 1}</span>
              </label>
              <pre className="hunk-pre">{b.slice(0, 8).join(String.fromCharCode(10))}{b.length > 8 ? `${String.fromCharCode(10)}… ${b.length - 8} more lines` : ''}</pre>
            </li>
          ))}
        </ol>
      ) : null}
      {pending ? checks : null}
      {pending && (
        <div className="msg-card-actions">
          <Button
            variant="secondary"
            label={skip.size === 0 ? 'Approve and write' : `Write ${kept.length} of ${blocks.length} changes`}
            icon={<Icon name="check" />}
            isDisabled={busy || kept.length === 0}
            onClick={() => (skip.size === 0 ? onDecide('approve') : onDecide('approve', kept))}
            tooltip="Writes this file only if it has not changed since the patch was prepared. Skipped changes keep the old lines. Runs nothing."
          />
          <Button variant="ghost" label="Reject" icon={<Icon name="x" />} isDisabled={busy} onClick={() => onDecide('reject')} />
          {onReview ? <Button variant="ghost" label="Review in editor" icon={<Icon name="fileCode" />} isDisabled={busy} onClick={onReview} tooltip="Open the proposed change as a side-by-side diff in the editor, with a checkbox per change." /> : null}
        </div>
      )}
    </div>
  );
}

export { SIGN_IN_EVENT, signInRequest, requestSignIn, requestResume } from './sign-in';
import { requestSignIn } from './sign-in';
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

/** Short picker name: the product name, plus the rest of the label only when two providers would read the same. */
export function shortProviderName(p: Provider, all: readonly Provider[] = [p]): string {
  const base = (q: Provider): string => {
    if (q.kind === 'claude-code') return 'Claude Code';
    if (q.kind === 'agent-cli' && /antigravity|\bagy\b/i.test(`${q.label} ${q.target}`)) return 'Antigravity';
    return q.label.replace(/\s*\([^)]*\)\s*$/, '').trim() || q.label;
  };
  const name = base(p);
  if (all.filter((q) => base(q) === name).length < 2) return name;
  const extra = /\(([^)]*)\)\s*$/.exec(p.label)?.[1];
  return extra ? `${name} (${extra})` : p.label;
}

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
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;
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
  const sendQueued = useRef(false);
  const importInput = useRef<HTMLInputElement>(null);
  const exportChat = async (taskId: string, title: string) => {
    const r = await api.tasks.export({ taskId });
    if (!r.ok) return setError(r.message);
    downloadJson(exportFileName(title), r.data);
  };
  const importChat = async (file: File) => {
    setHistOpen(false);
    if (file.size > MAX_IMPORT_BYTES) return setError('That file is too large to be a chat export.');
    const parsed = parseExport(await file.text());
    if (!parsed.ok) return setError(parsed.message);
    const r = await api.tasks.import({ data: parsed.data });
    if (!r.ok) return setError(r.message);
    setError(null);
    setOpen(r.data.id);
    await refresh();
  };
  const [timelineOpen, setTimelineOpen] = useState(false);
  const lastAnswerRef = useRef('');
  // A model the CLI supports that this list does not know yet (a newer release): typed once, remembered.
  const [customModel, setCustomModelState] = useState<string>(() => {
    try {
      return localStorage.getItem('orbyte:custom-model') ?? '';
    } catch {
      return '';
    }
  });
  const setCustomModel = (v: string) => {
    setCustomModelState(v);
    try {
      localStorage.setItem('orbyte:custom-model', v);
    } catch {
      /* a convenience */
    }
  };
  const [runEffort, setRunEffort] = useState('');
  const [autonomous, setAutonomous] = useState(false);
  // Include open file (default on): the editor's open file / selection goes with each message as quoted context.
  const [includeFile, setIncludeFile] = useState(() => {
    try {
      return localStorage.getItem(INCLUDE_FILE_KEY) !== '0';
    } catch {
      return true;
    }
  });
  const openFile = useActiveEditor(useProjectId());
  const toggleIncludeFile = () =>
    setIncludeFile((v) => {
      try {
        localStorage.setItem(INCLUDE_FILE_KEY, v ? '0' : '1');
      } catch {
        /* a preference only */
      }
      return !v;
    });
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
  // Shown when Send could not start a turn because no agent can run it (none connected, CLI missing or signed out).
  const [blocked, setBlocked] = useState<null | { why: 'none' | 'missing' | 'signed-out'; cli: AgentCli }>(null);
  const tools = useToolStatus();
  const [connectMode, setConnectMode] = useState<'login' | 'adc' | 'claude'>('login');
  // Auto-route per chat (default off), keyed by chat id; '' is the next new chat. Main makes the per-turn decision.
  const [routes, setRoutes] = useState<Record<string, { on: boolean; effort: string }>>(() => {
    try {
      const raw = JSON.parse(localStorage.getItem('orbyte:auto-route') ?? '{}') as unknown;
      return raw && typeof raw === 'object' ? (raw as Record<string, { on: boolean; effort: string }>) : {};
    } catch {
      return {};
    }
  });
  const [routeNote, setRouteNote] = useState<string | null>(null);
  const saveRoutes = (next: Record<string, { on: boolean; effort: string }>) => {
    setRoutes(next);
    try {
      localStorage.setItem('orbyte:auto-route', JSON.stringify(Object.fromEntries(Object.entries(next).slice(-200))));
    } catch {
      /* storage is optional */
    }
  };
  const [histOpen, setHistOpen] = useState(false);
  const [histQuery, setHistQuery] = useState('');
  // The composer Options and Chat history popovers close on a click outside them or Escape anywhere, like the menus.
  useEffect(() => {
    if (!optsOpen && !histOpen) return;
    const inside = (t: EventTarget | null, sel: string) => t instanceof Element && !!t.closest(sel);
    const down = (e: PointerEvent) => {
      if (optsOpen && !inside(e.target, '.opts-anchor')) (setOptsOpen(false), setSkillsOpen(false));
      if (histOpen && !inside(e.target, '.hist-menu, .hist-anchor, [aria-label="Chat history"]')) setHistOpen(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOptsOpen(false);
      setSkillsOpen(false);
      setHistOpen(false);
    };
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('pointerdown', down, true);
      document.removeEventListener('keydown', key);
    };
  }, [optsOpen, histOpen]);
  // Side chat drawer ("Ask in side chat"): the side chat's id, and text moved over from the main composer.
  const [side, setSide] = useState<{ id: string; prompt: string; providerId?: string; autoSend?: boolean } | null>(null);
  const [compacting, setCompacting] = useState(false);
  // A short note under one chat (fork made, compaction done); shown only while that chat is open.
  const [note, setNote] = useState<{ taskId: string; text: string } | null>(null);
  const chatNote = note && note.taskId === open ? note.text : null;
  const setChatNote = (text: string | null, taskId: string | null = open) => setNote(text && taskId ? { taskId, text } : null);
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
  useEffect(() => setOpenChat(myProjectId, open), [myProjectId, open]);
  // Another chat on screen: the side chat drawer (of the previous chat) closes.
  useEffect(() => setSide(null), [open]);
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
      const d = (e as CustomEvent<{ projectId: string; text: string; send?: boolean }>).detail;
      if (d.projectId !== myProjectId) return;
      if (d.send) {
        // A voice "start a task" the user said yes to: replace the prompt and send it once it has rendered.
        setPrompt(d.text.slice(0, 8000));
        sendQueued.current = true;
        return;
      }
      setPrompt((cur) => (cur && !/\s$/.test(cur) ? `${cur} ${d.text} ` : `${cur}${d.text} `).slice(0, 8000));
      requestAnimationFrame(() => [...document.querySelectorAll<HTMLTextAreaElement>('#asst-prompt')].find((el) => el.offsetParent !== null)?.focus());
    };
    // Ctrl+Alt+Down / Up (app-wide): the next or previous chat of this folder, newest first as listed.
    const onStep = (e: Event) => {
      const d = (e as CustomEvent<{ projectId: string; dir: 1 | -1 }>).detail;
      if (d.projectId !== myProjectId) return;
      const list = tasksRef.current ?? [];
      if (!list.length) return;
      setOpen((cur) => {
        const at = list.findIndex((t) => t.id === cur);
        return list[at < 0 ? (d.dir > 0 ? 0 : list.length - 1) : (at + d.dir + list.length) % list.length]!.id;
      });
    };
    window.addEventListener(STEP_CHAT_EVENT, onStep);
    // Ctrl+W in a chat: close it but keep it (hidden from the sidebar, listed under Past chats).
    const onClose = (e: Event) => {
      if ((e as CustomEvent<{ projectId: string }>).detail.projectId !== myProjectId) return;
      setOpen((cur) => {
        if (cur) closeChatKeep(cur);
        return null;
      });
    };
    window.addEventListener(CLOSE_CHAT_EVENT, onClose);
    window.addEventListener(OPEN_CHAT_EVENT, onOpen);
    window.addEventListener(CHAT_DELETED_EVENT, onDeleted);
    window.addEventListener(INSERT_PROMPT_EVENT, onInsert);
    const onSpeak = (e: Event) => {
      if ((e as CustomEvent<{ projectId: string }>).detail.projectId !== myProjectId) return;
      speakText(lastAnswerRef.current);
    };
    window.addEventListener(SPEAK_LAST_EVENT, onSpeak);
    return () => {
      window.removeEventListener(SPEAK_LAST_EVENT, onSpeak);
      window.removeEventListener(STEP_CHAT_EVENT, onStep);
      window.removeEventListener(CLOSE_CHAT_EVENT, onClose);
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
  // The stop button belongs to the chat that is running. Another chat waiting or running shows the normal send button
  // (a new message there is queued behind it), with a note in its tooltip.
  const activeHere = active !== null && active.id === open ? active : null;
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
  const modelList: ReadonlyArray<readonly [string, string]> = selected?.kind === 'claude-code' ? CLAUDE_MODELS : MODELS;
  const customOk = /^[A-Za-z0-9][A-Za-z0-9._:\-[\]]{0,99}$/.test(customModel.trim());
  const model = modelList.some(([v]) => v === runModel) ? runModel : runModel === OTHER_MODEL && customOk ? customModel.trim() : '';
  // Fixed-effort slugs (gemini-4-hydrogen-low/-medium/-high/-xhigh) already carry the effort; --effort would conflict.
  const effortFixed = selected?.kind !== 'claude-code' && slugHasEffort(model);
  const effortList: readonly string[] = selected?.kind === 'claude-code' ? EFFORTS : AGY_EFFORTS;
  const effort = effortList.includes(runEffort) ? runEffort : '';

  // Provider switch (Claude Code | Antigravity) and per-chat auto-route.
  const selectedKind = agentKindOf(selected);
  const connectedKinds = new Set(providers.map(agentKindOf).filter((k): k is AgentKind => k !== null));
  const agyProvider = providers.find((p) => p.kind === 'agent-cli') ?? null;
  const claudeProvider = providers.find((p) => p.kind === 'claude-code') ?? null;
  const chatKey = open ?? '';
  const routeCfg = routes[chatKey] ?? { on: false, effort: 'high' };
  const autoTools = autoRouteState(tools);
  const canAuto = !!agyProvider && !!claudeProvider && autoTools.allowed;
  const autoActive = routeCfg.on && canAuto && selectedKind === 'claude-code';
  // Auto on but Antigravity cannot run: every turn stays on Claude Code (no frontend route is sent) and the note says so.
  const autoFallback = autoActive && autoTools.fallback;
  const setRoute = (patch: Partial<{ on: boolean; effort: string }>) => saveRoutes({ ...routes, [chatKey]: { ...routeCfg, ...patch } });
  const sameKind = providers.filter((p) => p.kind === selected?.kind);
  const switchTo = (k: AgentKind) => {
    const target = providers.find((p) => p.kind === k);
    if (!target) {
      setConnectMode(k === 'claude-code' ? 'claude' : 'login');
      setConnecting(true);
      return;
    }
    if (selectedKind === k) return;
    setProviderId(target.id);
    // A manual choice always wins over auto-route: it turns auto off for this chat.
    if (routeCfg.on) {
      setRoute({ on: false });
      setRouteNote(`Auto-route is off for this chat: you chose ${AGENT_NAME[k]}.`);
    } else setRouteNote(null);
  };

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
    // Only a conversation sticks to its end; the welcome / connect screens start at the top.
    if (el && open) el.scrollTop = el.scrollHeight;
  }, [detail, open]);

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

  // Voice "start a task": send once the queued prompt is in the box (see onInsert).
  useEffect(() => {
    if (!sendQueued.current || !prompt.trim()) return;
    sendQueued.current = false;
    if (!active && hasFolder) void runTask();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prompt]);
  // "Run later" (for example when the usage limit resets): the message waits in the box, then runs as if sent.
  const queuedRun = useQueuedRun(
    `chat:${myProjectId}`,
    (text) => {
      if (prompt.trim() === text.trim()) void runTask();
      else {
        sendQueued.current = true;
        setPrompt(text);
      }
    },
    (text) => setPrompt((p) => (p.trim() ? p : text)),
  );
  const runTask = async () => {
    const cli: AgentCli = selected?.kind === 'agent-cli' ? 'agy' : 'claude';
    if (!providerId || !selected) {
      setBlocked({ why: 'none', cli: tools && !usable(tools.claude) && usable(tools.agy) ? 'agy' : 'claude' });
      return;
    }
    if (canSee(selected) && tools && !usable(tools[cli])) {
      setBlocked({ why: tools[cli].installed ? 'signed-out' : 'missing', cli });
      return;
    }
    setBlocked(null);
    setBusy(true);
    const sent = attached.flatMap((a) => a.items);
    const text = prompt.trim() || (attached.some((a) => a.kind === 'video') ? 'Look at the attached video and tell me what you see and how to fix or improve it.' : 'Look at the attached image(s) and tell me what you see and how to fix or improve it.');
    const auto = autoActive && !autoFallback && agyProvider ? { autoRoute: { frontendProviderId: agyProvider.id, model: AGY_BASE_MODEL, effort: routeCfg.effort as (typeof AGY_EFFORTS)[number] } } : {};
    const r = await api.tasks.run({ providerId, prompt: text, ...(sent.length ? { attachments: sent } : {}), ...(open && openTask ? { taskId: open } : {}), ...(model ? { model } : {}), ...(effort && !effortFixed ? { effort: effort as (typeof EFFORTS)[number] } : {}), ...(autonomous ? { autonomous: true } : {}), ...auto, ...(includeFile && openFile ? { activeFile: openFile } : {}) });
    setBusy(false);
    setUndoNote(null);
    setError(r.ok ? null : r.message);
    if (r.ok) {
      // A new chat keeps the auto-route choice it was started with.
      if (!open && routes['']) {
        const { ['']: draft, ...rest } = routes;
        saveRoutes({ ...rest, [r.data.id]: draft! });
      }
      setRouteNote(null);
      setPrompt('');
      attachedRef.current = [];
      setAttached([]);
      setAttachError(null);
      setOpen(r.data.id);
    }
    await refresh();
  };

  /** After an Antigravity failure: the same prompt again in the same chat, on Claude Code. Only on the user's click. */
  const retryOnClaude = async (asked: string) => {
    if (!claudeProvider || !open || !asked.trim()) return;
    setBusy(true);
    const r = await api.tasks.run({ providerId: claudeProvider.id, prompt: asked.slice(0, 8000), taskId: open, ...(autonomous ? { autonomous: true } : {}) });
    setBusy(false);
    setError(r.ok ? null : r.message);
    if (r.ok) setProviderId(claudeProvider.id);
    await refresh();
  };

  const undoRun = async (taskId: string, sinceEventId?: string) => {
    setBusy(true);
    const r = await api.tasks.undo({ taskId, ...(sinceEventId ? { sinceEventId } : {}) });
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

  /** "Fork from here": a new chat with the conversation up to and including this message, nested under this chat. */
  const forkAt = async (eventId: string) => {
    if (!open) return;
    setBusy(true);
    const r = await api.tasks.fork({ taskId: open, upToEventId: eventId });
    setBusy(false);
    setError(r.ok ? null : r.message);
    if (!r.ok) return;
    saveForkLink(r.data.id, open);
    setChatNote('Forked. Your next message continues from that point; the original chat is unchanged.', r.data.id);
    setOpen(r.data.id);
    await refresh();
  };

  /** "Ask in side chat": a side chat record seeded with this chat (up to the quoted message), opened in the drawer. */
  const openSide = async (eventId?: string, quote?: string, carry = '') => {
    if (!open) return;
    setBusy(true);
    const r = await api.tasks.fork({ taskId: open, side: true, ...(eventId ? { upToEventId: eventId } : {}), ...(quote ? { quote: quoteOf(quote) } : {}) });
    setBusy(false);
    setError(r.ok ? null : r.message);
    if (!r.ok) return;
    saveSideChat(r.data.id, open);
    setSide({ id: r.data.id, prompt: carry });
    await refresh();
  };

  /** "Second opinion": a side chat where the other agent (when both are connected) reviews this diff, sent at once. */
  const secondOpinion = async (p: PatchArtifact) => {
    if (!open) return;
    const mine = agentKindOf(selected);
    const other = providers.find((x) => agentKindOf(x) !== mine) ?? selected;
    if (!other) return;
    setBusy(true);
    const r = await api.tasks.fork({ taskId: open, side: true, quote: quoteOf(`Proposed change to ${p.path}:\n${p.diff}`) });
    setBusy(false);
    setError(r.ok ? null : r.message);
    if (!r.ok) return;
    saveSideChat(r.data.id, open);
    setSide({ id: r.data.id, prompt: secondOpinionPrompt(p.path), providerId: other.id, autoSend: true });
    await refresh();
  };

  /** "Compact now": summarize this chat with the selected agent; later turns are seeded with the summary. */
  const compactNow = async () => {
    if (!open || !selected) return;
    setCompacting(true);
    setChatNote('Compacting the conversation…');
    const r = await api.tasks.compact({ taskId: open, providerId: selected.id, ...(model ? { model } : {}) });
    setCompacting(false);
    setError(r.ok ? null : r.message);
    setChatNote(r.ok ? (r.data.compacted ? `Context compacted: ${r.data.messages} message${r.data.messages === 1 ? '' : 's'} summarized.` : 'Nothing new to compact yet.') : null);
    await loadDetail(open);
  };

  const decide = async (item: Pending, decision: 'approve' | 'reject', keep?: number[]) => {
    setBusy(true);
    const r = await api.approvals.decide({ taskId: item.taskId, patchId: item.patch.id, decision, ...(keep ? { keep } : {}) });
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
  // Side chats stay out of the main chat list; history (this menu and Ctrl+Y) lists them.
  const sideChats = loadSideChats();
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
  const turns: Turn<AgentEvent>[] = turnsOf(chat?.events ?? []);
  lastAnswerRef.current = (() => {
    for (let i = turns.length - 1; i >= 0; i--) {
      const r = turns[i]!.replies.filter((x) => x.trim()).at(-1);
      if (r) return r;
    }
    return '';
  })();
  // Compaction dividers ("Context compacted — N messages summarized"), placed where the summarized part ends.
  const dividers = dividerSlots(turns, compactionsOf(chat?.events ?? []));
  const divider = (marks: CompactionMark[] | undefined) =>
    marks?.map((m) => (
      <details key={m.id} className="compact-divider" data-testid="compact-divider">
        <summary>
          <span className="compact-divider-line" aria-hidden="true" />
          <span className="compact-divider-label small">
            Context compacted — {m.summarized} message{m.summarized === 1 ? '' : 's'} summarized{m.auto ? ' (automatic)' : ''}
          </span>
          <span className="compact-divider-line" aria-hidden="true" />
        </summary>
        <div className="compact-divider-summary small">
          <p className="muted">The agent now gets this summary instead of the earlier messages. The full history stays here.</p>
          <RichText text={m.summary} />
        </div>
      </details>
    ));
  // Hover actions on a message. Fork needs the chat to be idle (a fork copies what is recorded).
  const msgActions = (forkId: string | null, sideQuote: string | null, sideId: string | null) =>
    (forkId || sideQuote !== null) && (
      <div className="msg-actions" role="toolbar" aria-label="Message actions">
        {forkId && (
          <button type="button" className="msg-action" disabled={busy || !!active} title="Fork from here: a new chat with the conversation up to this message" onClick={() => void forkAt(forkId)}>
            <Icon name="fork" />
            <span>Fork from here</span>
          </button>
        )}
        {sideQuote !== null && sideId && (
          <button type="button" className="msg-action" disabled={busy || !!active} title="Ask in side chat: a side question about this answer, kept out of this thread" onClick={() => void openSide(sideId, sideQuote)}>
            <Icon name="message" />
            <span>Ask in side chat</span>
          </button>
        )}
      </div>
    );
  // Patches belong to the turn whose events name them; any not named (older records) show under the last turn.
  const claimed = new Set((chat?.events ?? []).map((e) => e.artifactId).filter((x): x is string => !!x));
  const pendingIds = new Set(pending.map((p) => p.patch.id));
  // Orbyte cannot ask agy whether it is signed in, so Sign in is offered only on evidence that it is not:
  // a failure in the open chat, or the most recently finished task having failed.
  const lastDone = (tasks ?? []).filter((t) => t.status === 'completed' || t.status === 'failed').sort((a, b) => b.updatedAt - a.updatedAt)[0];
  // A later reply clears an earlier failure: once the CLI answered, it is evidently signed in.
  const evs = chat?.events ?? [];
  const lastFail = evs.reduce((n, e, i) => (e.type === 'error' || e.type === 'patch.failed' ? i : n), -1);
  const lastReply = evs.reduce((n, e, i) => (e.type === 'model.response' ? i : n), -1);
  const showSignIn = isLoginCli(selected) && (lastFail > lastReply || (!chat && lastDone?.status === 'failed'));

  // The composer picker shows a short product name ("Claude Code", "Antigravity"); the full label is the tooltip.
  // Several providers of the chosen agent (e.g. two Antigravity sign-ins): a picker among them, with the agent's logo.
  const providerSelect = (id: string) =>
    sameKind.length > 1 && (
      <label className="pill-select provider-pill" title={selected ? `Provider: ${selected.label}` : 'Provider'}>
        <span className="visually-hidden">Provider</span>
        <ProviderLogo kind={selectedKind} size="sm" />
        <select id={id} value={providerId} onChange={(e) => setProviderId(e.target.value)}>
          {sameKind.map((p) => (
            <option key={p.id} value={p.id} title={p.label}>
              {shortProviderName(p, providers)}
            </option>
          ))}
        </select>
        <Icon name="chevronDown" />
      </label>
    );
  // Claude Code | Antigravity, one click, same chat. A missing agent opens its Connect card instead.
  const providerSwitch = (
    <div className="agent-switch" role="radiogroup" aria-label="Agent for the next message">
      {(['claude-code', 'agent-cli'] as const).map((k) => {
        const has = connectedKinds.has(k);
        const on = selectedKind === k;
        return (
          <button
            key={k}
            type="button"
            role="radio"
            aria-checked={on}
            className="agent-seg"
            data-missing={has ? undefined : ''}
            title={!has ? `Connect ${AGENT_NAME[k]}` : on ? `${AGENT_NAME[k]} answers the next message` : `Switch this chat to ${AGENT_NAME[k]}`}
            onClick={() => switchTo(k)}
          >
            <ProviderLogo kind={k} size="sm" />
            <span className="agent-seg-name">{AGENT_NAME[k]}</span>
          </button>
        );
      })}
    </div>
  );
  const autoTitle = !autoTools.allowed
    ? (autoTools.note ?? 'Auto needs Claude Code.')
    : autoFallback
      ? (autoTools.note ?? '')
      : canAuto
    ? 'Auto: frontend → Antigravity. A turn whose files are all frontend (src/renderer/**, *.tsx, *.jsx, *.css, *.scss, *.html) goes to Antigravity; planning and mixed turns stay on Claude Code. Choosing an agent yourself turns this off for the chat.'
    : 'Connect both Claude Code and Antigravity to route frontend turns automatically.';
  const autoControl = (
    <span className="auto-route">
      <button
        type="button"
        className="auto-chip"
        aria-pressed={autoActive}
        disabled={!canAuto}
        title={autoTitle}
        onClick={() => {
          const on = !autoActive;
          setRoute({ on });
          if (on && claudeProvider && selectedKind !== 'claude-code') setProviderId(claudeProvider.id);
          setRouteNote(null);
        }}
      >
        <Icon name="zap" />
        <span className="auto-chip-long">Auto: frontend → Antigravity</span>
        <span className="auto-chip-short" aria-hidden="true">Auto</span>
      </button>
      {autoActive && (
        <label className="auto-effort" title="Effort for turns routed to Antigravity (Gemini 4 Hydrogen)">
          <span className="visually-hidden">Auto-route effort</span>
          <select aria-label="Auto-route effort" value={routeCfg.effort} onChange={(e) => setRoute({ effort: e.target.value })}>
            {AGY_EFFORTS.map((v) => (
              <option key={v} value={v}>
                {v}
              </option>
            ))}
          </select>
          <Icon name="chevronDown" />
        </label>
      )}
    </span>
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
                  {forkRows(shownHistory, loadForkLinks()).map(({ chat: t, depth, parent }) => {
                    const isOpen = OPEN.includes(t.status);
                    return (
                      <li key={t.id} className="hist-item" data-fork={parent ? '' : undefined} style={depth ? ({ '--fork-depth': depth } as CSSProperties) : undefined} aria-current={open === t.id ? 'true' : undefined}>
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
                            <span className="hist-title">
                              {parent ? (
                                <span className="fork-mark" role="img" aria-label={`Forked from ${titleOf(parent)}`}>
                                  <Icon name="fork" />
                                </span>
                              ) : null}
                              {titleOf(t)}
                            </span>
                            <span className="muted small">
                              {when(t.createdAt)} · {statusLabel(t.status)}
                            </span>
                          </button>
                        )}
                        <button
                          type="button"
                          className="icon-btn ghost"
                          aria-label={`Export ${titleOf(t)}`}
                          title="Export this chat to a file (to open it on another PC)"
                          onClick={() => void exportChat(t.id, titleOf(t))}
                        >
                          <Icon name="download" />
                        </button>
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
              <div className="hist-foot">
                <button type="button" className="link-btn small" onClick={() => importInput.current?.click()} title="Open a chat exported from Orbyte on this or another PC, as a new chat in this folder">
                  <Icon name="upload" /> Import chat…
                </button>
                <input
                  ref={importInput}
                  type="file"
                  accept=".json,application/json"
                  hidden
                  aria-label="Chat file to import"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = '';
                    if (f) void importChat(f);
                  }}
                />
              </div>
            </div>
          )}
        </header>

        <div className="asst-chat" ref={chatRef}>
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}

          {showConnect && (
            <section className="asst-connect" aria-label="Connect an agent">
              <p className="asst-connect-title">{providers.length ? 'Add an agent' : 'Connect an agent to start'}</p>
              <p className="muted small asst-connect-sub">Both run on this computer with their own sign-in. Orbyte never reads that sign-in, and every edit waits for your approval.</p>
              <ConnectCards connected={connectedKinds} chosen={connectMode} onPick={setConnectMode} />
              <ConnectCli
                api={api}
                initialMode={connectMode}
                onCancel={providers.length > 0 ? () => setConnecting(false) : undefined}
                onAdded={(p) => {
                  setConnecting(false);
                  setProviderId(p.id);
                  void loadProviders();
                }}
              />
            </section>
          )}

          {!open && !hasFolder ? (
            <Welcome onBoard={() => void window.dispatchEvent(new CustomEvent(GO_PANE_EVENT, { detail: { projectId: myProjectId, area: 'draw' } }))} />
          ) : null}
          {!open && !showConnect && hasFolder && (
            <div className="asst-empty">
              <span className="asst-empty-icon" aria-hidden="true">
                <Icon name="logo" />
              </span>
              <p className="asst-empty-title">What should we build?</p>
              <p className="muted">Describe a change below. {actMode ? 'This assistant can edit files and run commands, and asks you before each one.' : 'Edits come back as patches you approve before anything is written.'}</p>
              <ul className="asst-empty-agents" aria-label="Agents">
                {(['claude-code', 'agent-cli'] as const).map((k) => (
                  <li key={k}>
                    <ProviderLogo kind={k} size="sm" />
                    <span>{AGENT_NAME[k]}</span>
                    {connectedKinds.has(k) ? (
                      <span className="agent-card-status" data-on="">
                        <span className="dot" aria-hidden="true" />
                        Connected
                      </span>
                    ) : (
                      <button type="button" className="link-btn" onClick={() => switchTo(k)}>
                        Connect
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {open && !chat && <p className="muted">Loading…</p>}

          {chat && openTask &&
            turns.map((t, i) => {
              const last = i === turns.length - 1;
              const kind = t.agent.kind ?? (last ? selectedKind : null);
              const ids = new Set(t.events.map((e) => e.artifactId).filter(Boolean));
              const arts = chat.artifacts.filter((p) => ids.has(p.id) || (last && !claimed.has(p.id)));
              const fails = t.events.filter((e) => e.type === 'error' || e.type === 'patch.failed');
              const runsT = t.events.filter((e) => e.type === 'provider.run');
              const sup = t.events.filter((e) => e.type === 'context.supplied');
              const running = last && OPEN.includes(openTask.status);
              const modelLabel = agentModelLabel(t.agent);
              const routeLine = t.agent.routeReason ? `Auto-routed — ${t.agent.routeReason}` : t.agent.switched === 'manual' ? 'Switched to this agent' : null;
              const stepList = last ? visibleSteps(steps[openTask.id]) : [];
              const quiet = !last && t.replies.length === 0 && arts.length === 0 && fails.length === 0;
              return (
                <Fragment key={t.events[0]?.id ?? i}>
                  {divider(dividers.get(i))}
                  <div className="msg msg-user">
                    <span className="avatar user" aria-hidden="true">
                      <Icon name="user" />
                    </span>
                    <p className="bubble">{t.asked || <span className="muted">Prompt not recorded for this task.</span>}</p>
                    {!running && msgActions(userEventId(t), null, null)}
                  </div>
                  {!quiet && (
                    <div className="msg msg-assistant" data-agent={kind ?? undefined}>
                      <span className="avatar agent-avatar" aria-hidden="true">
                        {kind ? <ProviderLogo kind={kind} size="md" /> : <Icon name="logo" />}
                      </span>
                      <div className="msg-body">
                        <p className="msg-author">
                          <span className="msg-agent">{kind ? AGENT_NAME[kind] : 'Assistant'}</span>
                          {modelLabel && (
                            <span className="msg-model" title={[t.agent.model ?? modelLabel, t.agent.effort ? `effort ${t.agent.effort}` : null].filter(Boolean).join(' · ')}>
                              {modelLabel}
                            </span>
                          )}
                          {last && (
                            <span className="task-status" data-status={openTask.status}>
                              {statusLabel(openTask.status)}
                            </span>
                          )}
                        </p>
                        {routeLine && <p className="msg-route small" title={routeLine}>{routeLine}</p>}
                        {t.replies.map((m, j) => (
                          <RichText key={j} text={m} />
                        ))}
                        {!running && t.replies.length > 0 && (() => {
                          const replyId = lastReplyEventId(t);
                          return msgActions(replyId, t.replies.join('\n\n'), replyId);
                        })()}
                        {arts.map((p) => {
                          const item = pending.find((x) => x.patch.id === p.id);
                          return (
                            <PatchCard
                              key={p.id}
                              patch={p}
                              pending={pendingIds.has(p.id)}
                              busy={busy}
                              onDecide={(d, keep) => item && void decide(item, d, keep)}
                              onReview={() => {
                                if (!item) return;
                                window.dispatchEvent(new CustomEvent(GO_PANE_EVENT, { detail: { projectId: myProjectId, area: 'editor' } }));
                                openReview({ projectId: myProjectId, taskId: item.taskId, patchId: p.id, path: p.path });
                              }}
                              checks={
                                item ? (
                                  <PatchChecks
                                    taskId={item.taskId}
                                    patchId={p.id}
                                    busy={busy}
                                    onSecondOpinion={() => void secondOpinion(p)}
                                  />
                                ) : undefined
                              }
                            />
                          );
                        })}
                        {fails.map((e) => (
                          <p key={e.id} className="msg-text error">
                            {took(e.summary)}
                          </p>
                        ))}
                        {last && !running && t.failed && kind === 'agent-cli' && claudeProvider && (
                          <div className="msg-retry" role="group" aria-label="Antigravity failed">
                            <span className="small muted">Antigravity did not finish this turn. Nothing was retried.</span>
                            <button type="button" className="btn small" disabled={busy || !!active} onClick={() => void retryOnClaude(t.asked)}>
                              <ProviderLogo kind="claude-code" size="sm" /> Retry on Claude Code
                            </button>
                          </div>
                        )}
                        {running && t.replies.length === 0 && arts.length === 0 && (
                          <div className="typing" aria-live="polite">
                            <p className="typing-line muted">
                              <span className="think-dots" aria-hidden="true">
                                <i />
                                <i />
                                <i />
                              </span>
                              <span className="typing-text">Working with {kind ? AGENT_NAME[kind] : 'the assistant'}…</span>
                              <span className="elapsed">
                                <Elapsed since={openTask.createdAt} />
                              </span>
                              <button type="button" className="link-btn" onClick={() => void cancelTask(openTask.id)}>
                                Cancel
                              </button>
                            </p>
                            {live[openTask.id] ? (
                              <div className="live-code" aria-label="Code being written">
                                <div className="live-code-head">{live[openTask.id]?.title}</div>
                                <pre ref={(el) => { if (el) el.scrollTop = el.scrollHeight; }}>{live[openTask.id]?.code}</pre>
                              </div>
                            ) : (
                              <div className="skeleton" aria-hidden="true">
                                <i />
                                <i />
                                <i />
                              </div>
                            )}
                          </div>
                        )}
                        {stepList.length > 0 && (
                          <details className="agent-steps-box">
                            <summary className="small">
                              <span className="agent-steps-count">{stepList.length} step{stepList.length === 1 ? '' : 's'}</span>
                              <span className="agent-steps-last muted">{stepList[stepList.length - 1]}</span>
                            </summary>
                            <ul className="agent-steps" aria-label="Agent steps">
                              {stepList.map((s, k) => (
                                <li key={k} className={k === stepList.length - 1 ? 'current' : undefined}>
                                  {s}
                                </li>
                              ))}
                            </ul>
                          </details>
                        )}
                        {last && openTask.status === 'completed' && t.replies.length === 0 && arts.length === 0 && fails.length === 0 && <p className="muted">The assistant finished without a reply or a change.</p>}
                        {(runsT.length > 0 || sup.length > 0) && (
                          <div className="msg-meta">
                            {runsT.map((e) => (
                              <span key={e.id} className="muted small">
                                {took(e.summary)}
                              </span>
                            ))}
                            {sup.map((e) => {
                              const pl = payload(e) as { parts?: { name: string; chars: number }[]; dropped?: string[]; flags?: string[]; handoffFrom?: string | null };
                              return (
                                <details key={e.id} className="muted small" data-testid="context-sent">
                                  <summary>Context sent: {(pl.parts ?? []).map((x) => x.name).join(', ') || 'nothing'}</summary>
                                  <p>
                                    {(pl.parts ?? []).map((x) => `${x.name} (${x.chars} characters)`).join(', ')}
                                    {pl.handoffFrom ? ' · includes a handoff' : ''}
                                    {pl.dropped?.length ? ` · left out for space: ${pl.dropped.join(', ')}` : ''}
                                    {pl.flags?.length ? ` · ${pl.flags.join('; ')}` : ''}
                                  </p>
                                </details>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </Fragment>
              );
            })}
          {chat && openTask && divider(dividers.get(turns.length))}
          {chat && chatNote && (
            <p className="muted small chat-note" role="status" data-testid="chat-note">
              {chatNote}
            </p>
          )}
        </div>

        {side && (
          <SideChat
            key={side.id}
            api={api}
            sideId={side.id}
            providers={providers}
            providerId={side.providerId ?? providerId}
            Text={RichText}
            initialPrompt={side.prompt}
            autoSend={side.autoSend}
            onClose={() => setSide(null)}
            onBringBack={(draft) => {
              setPrompt((cur) => `${cur}${cur && !/\n$/.test(cur) ? '\n\n' : ''}${draft}`.slice(0, 8000));
              requestAnimationFrame(() => [...document.querySelectorAll<HTMLTextAreaElement>('#asst-prompt')].find((el) => el.offsetParent !== null)?.focus());
            }}
          />
        )}

        {!hasFolder && (
          <p className="composer-notice" role="status">
            No folder is open, so the agent has nothing to work on. Use File &gt; Open Folder first.
          </p>
        )}
        {blocked ? (
          <section className="no-agent-card" role="alert" aria-label="No agent can run this" data-testid="no-agent-card">
            <div className="no-agent-head">
              <Icon name="circleAlert" />
              <strong>
                {blocked.why === 'none'
                  ? 'Connect an agent to send this'
                  : blocked.why === 'missing'
                    ? `${INSTALL[blocked.cli].name} is not installed`
                    : `${INSTALL[blocked.cli].name} is not signed in`}
              </strong>
              <button type="button" className="icon-btn ghost" aria-label="Dismiss" title="Dismiss" onClick={() => setBlocked(null)}>
                <Icon name="x" />
              </button>
            </div>
            <p className="small muted">
              {blocked.why === 'none'
                ? 'Your message is kept. Orbyte runs Claude Code or the Antigravity CLI on this computer; install one, sign in, then connect it.'
                : blocked.why === 'missing'
                  ? 'Your message is kept. Install it with the official command, press Check again, then Send.'
                  : 'Your message is kept. Sign in (it opens the Terminal), then Send again.'}
            </p>
            <AgentSetup only={[blocked.cli]} />
            {blocked.why === 'none' ? (
              <button type="button" className="btn small primary" onClick={() => { setBlocked(null); setConnecting(true); }}>
                Connect an agent
              </button>
            ) : null}
          </section>
        ) : null}
        {queuedRun.queued ? <QueuedBanner queued={queuedRun.queued} what="This message runs" onCancel={queuedRun.cancel} /> : null}
        <form
          className="composer"
          aria-label={open ? 'Follow-up' : 'New task'}
          onSubmit={(e) => {
            e.preventDefault();
            if (!hasFolder) {
              setError('Open a folder first (File > Open Folder). The agent works inside a folder, so Send does nothing without one.');
              return;
            }
            if (!active && (prompt.trim() || attached.length) && !attaching) void runTask();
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
          {/* One card: agent switch, Auto and target on top, the prompt, then the toolbar. */}
          <div className="composer-box" data-point="composer">
          <ComposerTop>
            {providerSwitch}
            {autoControl}
          </ComposerTop>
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
            onChange={(e) => setPrompt(e.target.value)}
            onPaste={(e) => {
              const files = [...e.clipboardData.files].filter((f) => f.type.startsWith('image/') || f.type.startsWith('video/'));
              if (files.length && canSee(selected)) {
                e.preventDefault();
                void addFiles(files);
              }
            }}
            onKeyDown={(e) => {
              // Ctrl+Shift+Enter: ask what is typed in a side chat about this chat instead of the main thread.
              if (e.key === 'Enter' && e.shiftKey && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                if (open && openTask && !active && !busy) {
                  const carry = prompt;
                  setPrompt('');
                  void openSide(undefined, undefined, carry);
                }
                return;
              }
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
            placeholder={providers.length === 0 ? 'No agent connected yet. Type your request; Send shows how to set one up.' : 'Ask anything, @file to mention. Enter to send, Shift+Enter for a new line.'}
          />
          <ContextSuggest enabled={!active && providers.length > 0} prompt={prompt} onAdd={(path) => setPrompt((p) => `${p.replace(/\s*$/, '')} @${path} `)} />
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
                <label className="pill-select model-pill" title={`Model for this run: ${model ? (modelList.find(([v]) => v === model)?.[1] ?? model) : 'the CLI default'}`}>
                <Icon name="sparkles" />
                <select aria-label="Model" value={runModel === OTHER_MODEL ? OTHER_MODEL : model} onChange={(e) => setRunModel(e.target.value)}>
                  <option value="">Default model</option>
                  {modelList.map(([v, l]) => (
                    <option key={v} value={v}>{l}</option>
                  ))}
                  <option value={OTHER_MODEL}>Other model…</option>
                </select>
                <Icon name="chevronDown" />
                </label>
                {runModel === OTHER_MODEL && (
                  <input
                    className="pill-select model-custom"
                    aria-label="Custom model id"
                    aria-invalid={customModel.trim() !== '' && !customOk}
                    placeholder="model id, e.g. claude-opus-6"
                    title="A model id the CLI supports. Until it is valid, the CLI default is used."
                    value={customModel}
                    spellCheck={false}
                    maxLength={100}
                    onChange={(e) => setCustomModel(e.target.value)}
                  />
                )}
              </>
            )}
            {showSignIn && (
              <Button variant="ghost" label="Sign in" icon={<Icon name="terminal" />} onClick={() => requestSignIn(selected?.kind === 'claude-code' ? 'claude auth login' : 'agy')} tooltip={selected?.kind === 'claude-code' ? 'Opens the Terminal and runs claude auth login, which signs you in through your browser' : 'Opens the Terminal and runs agy, which signs you in through your browser'} />
            )}
            <span className="opts-anchor">
              <button type="button" className="pill-select skills-chip" aria-haspopup="dialog" aria-expanded={optsOpen} aria-label={`Options${autonomous ? ' · Auto' : ''}`} title="Effort, approval mode and skills" onClick={() => setOptsOpen((o) => !o)}>
                <Icon name="settings" />
                <span>Options{autonomous ? ' · Auto' : ''}</span>
              </button>
              {optsOpen && (
                <div className="opts-pop" role="dialog" aria-label="Options" onKeyDown={(e) => { if (e.key === 'Escape') setOptsOpen(false); }}>
                {isLoginCli(selected) && !effortFixed && (
                <div className="opts-row">
                <span className="opts-label" aria-hidden="true">Effort</span>
                <label className="pill-select" title="Reasoning effort for this run">
                <select aria-label="Effort" value={effort} onChange={(e) => setRunEffort(e.target.value)}>
                  <option value="">Default effort</option>
                  {effortList.map((v) => (
                    <option key={v} value={v}>{v}</option>
                  ))}
                </select>
                <Icon name="chevronDown" />
                </label>
                </div>
                )}
            <div className="opts-row">
            <span className="opts-label" aria-hidden="true">Approval</span>
            <label className="pill-select" title="Approval-first asks before every change. Autonomous applies safe file changes by itself within limits; sensitive files, commands and network always ask.">
              <select aria-label="Mode" value={autonomous ? 'auto' : 'ask'} onChange={(e) => setAutonomous(e.target.value === 'auto')}>
                <option value="ask">Ask first</option>
                <option value="auto">Autonomous</option>
              </select>
              <Icon name="chevronDown" />
            </label>
            </div>
            {open && openTask && (
              <div className="opts-row">
                <span className="opts-label" aria-hidden="true">Context</span>
                <button
                  type="button"
                  className="pill-select"
                  data-testid="compact-now"
                  disabled={compacting || busy || !!active || !isLoginCli(selected)}
                  title="Summarize this chat so far with the selected agent. Later messages send the summary instead of the full history; the history stays visible here."
                  onClick={() => {
                    setOptsOpen(false);
                    void compactNow();
                  }}
                >
                  <Icon name="layers" />
                  <span>{compacting ? 'Compacting…' : 'Compact now'}</span>
                </button>
              </div>
            )}
            <div className="opts-row">
            <span className="opts-label" aria-hidden="true">Skills</span>
            <span className="skills-anchor">
              <button type="button" className="pill-select skills-chip" aria-haspopup="dialog" aria-expanded={skillsOpen} aria-label={`Skills${skillList && skillList.skills.some((k) => k.enabled) ? ` · ${skillList.skills.filter((k) => k.enabled).length}` : ''}`} title="Skills the assistant can use" onClick={() => { setSkillsOpen((o) => !o); loadSkills(); }}>
                <Icon name="puzzle" />
                <span>{skillList && skillList.skills.some((k) => k.enabled) ? `${skillList.skills.filter((k) => k.enabled).length} on` : 'Choose'}</span>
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
                    <p className="small muted skills-pop-note">No skills yet. Add some from the Skills view (More menu, or Agent layout tabs).</p>
                  )}
                </div>
              )}
            </span>
            </div>
                </div>
              )}
            </span>
            {selected?.quotaNotice && (
              <span className="composer-info" tabIndex={0} role="img" aria-label={selected.quotaNotice} title={selected.quotaNotice}>
                <Icon name="info" />
              </span>
            )}
            <span className="composer-spacer" />
            {open && openTask && (
              <button
                type="button"
                className="icon-btn side-chat-btn"
                aria-label="Ask in side chat"
                data-testid="side-chat-open"
                title="Ask in side chat (Ctrl+Shift+Enter): a side question about this chat that stays out of the main thread"
                disabled={busy || !!active}
                onClick={() => {
                  const carry = prompt;
                  setPrompt('');
                  void openSide(undefined, undefined, carry);
                }}
              >
                <Icon name="message" />
              </button>
            )}
            <button
              type="button"
              className="pill-select mode-pill file-chip"
              aria-label="Include open file"
              aria-pressed={includeFile}
              data-testid="include-open-file"
              title={openFile ? (includeFile ? `Sending ${openFile.path}${openFile.startLine ? ` (selected lines)` : ''} with the message as quoted context. Click to stop.` : `Click to send ${openFile.path} with the message.`) : includeFile ? 'Include open file: no file is open in the editor.' : 'Include open file is off.'}
              onClick={toggleIncludeFile}
            >
              <Icon name="fileCode" />
              <span>{openFile ? activeEditorLabel(openFile) : 'Open file'}</span>
            </button>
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
            {activeHere ? (
              <button type="button" className="icon-btn primary send stop" aria-label={`Cancel task ${short(activeHere.id)}`} title="Stop this run" onClick={() => void cancelTask(activeHere.id)}>
                <Icon name="square" />
              </button>
            ) : (
              <>
              <QueueRunButton kind={selected?.kind === 'agent-cli' ? 'agent-cli' : selected?.kind === 'claude-code' ? 'claude-code' : undefined} what="Run" disabled={!prompt.trim() || !!queuedRun.queued} onQueue={(at) => queuedRun.queue(at, prompt.trim())} />
              <button type="submit" className="icon-btn primary send" aria-label="Run" title={active ? 'Run (another chat is still working, so this one waits its turn)' : 'Run'} disabled={busy || (!prompt.trim() && !attached.length) || attaching > 0 || (attached.length > 0 && !!selected && !canSee(selected))}>
                <Icon name="send" />
              </button>
              </>
            )}
          </div>
          </div>
          <DictationNotes dictation={dictation} />
          {/* Reserved-height status line: usage, routing note and undo never push the composer around. */}
          <div className="composer-status" aria-live="polite">
            {routeNote ? (
              <p className="muted small composer-note route-note">
                <Icon name="info" /> {routeNote}
              </p>
            ) : autoFallback || (routeCfg.on && !autoTools.allowed) ? (
              <p className="muted small composer-note route-note" data-testid="auto-fallback-note">
                <Icon name="info" /> {autoTools.note}
              </p>
            ) : autoActive ? (
              <p className="muted small composer-note route-note">
                <Icon name="zap" /> Auto-route on: frontend-only turns go to Antigravity · Hydrogen {routeCfg.effort}
              </p>
            ) : (
              <UsageLine usage={usage[selected?.kind === 'claude-code' ? 'claude' : 'agy']} cli={selected?.kind === 'claude-code' ? 'claude' : 'agy'} />
            )}
            {open && chat && chat.events.length > 0 ? (
              <p className="muted small composer-note">
                <Button variant="ghost" label="Timeline" onClick={() => setTimelineOpen(true)} tooltip="Every recorded step of this chat on a timeline, with fork and undo from any point" />
              </p>
            ) : null}
            {timelineOpen && open && chat ? (
              <RunTimeline
                events={chat.events}
                busy={busy || !!active}
                onClose={() => setTimelineOpen(false)}
                onFork={(id) => (setTimelineOpen(false), void forkAt(id))}
                onUndoFrom={(id) => (setTimelineOpen(false), void undoRun(open, id))}
              />
            ) : null}
            {open && !active && chat && canUndo(chat.events) && (
              <p className="muted small composer-note">
                <Button variant="ghost" label="Undo this run" onClick={() => void undoRun(open)} isDisabled={busy} tooltip="Reverts this chat's applied changes, newest first. Files you edited since are left alone." />
                {undoNote ? ` ${undoNote}` : ''}
              </p>
            )}
          </div>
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
            {/* Only what the agent can actually do in this mode; tools it cannot use are not listed. */}
            {TOOLS.filter((t) => t.on || (actMode && (t.name === 'Run command' || t.name === 'Run tests'))).map((t) => (
              <li key={t.name} className="tool-row" title={`${t.note}. Fixed by the safety policy.`}>
                <Icon name={t.icon} />
                <span>{t.name}</span>
                <span className="tool-state" data-on={t.on}>
                  {t.on ? 'Allowed' : 'Asks first'}
                </span>
              </li>
            ))}
          </ul>
        </section>

        {/* Shown only while patches wait (with their count); an empty "nothing waiting" card was noise. */}
        {pending.length > 0 ? (
        <section className="card side-card" aria-labelledby="approvals-h">
          <h3 id="approvals-h" className="side-h">
            Waiting for approval <span className="count">{pending.length}</span>
          </h3>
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
        </section>
        ) : null}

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
              {forkRows(tasks.filter((t) => !isSideChat(t, sideChats) && (!chatQuery.trim() || titleOf(t).toLowerCase().includes(chatQuery.trim().toLowerCase()))), loadForkLinks()).map(({ chat: t, depth, parent }) => {
                const isOpen = OPEN.includes(t.status);
                return (
                  <li key={t.id} className="history-row" data-fork={parent ? '' : undefined} style={depth ? ({ '--fork-depth': depth } as CSSProperties) : undefined} aria-current={open === t.id ? 'true' : undefined}>
                    <button type="button" className="side-item" onClick={() => setOpen(t.id)} title={parent ? `Forked from ${titleOf(parent)} · ${when(t.createdAt)}` : when(t.createdAt)}>
                      {parent ? (
                        <span className="fork-mark" role="img" aria-label={`Forked from ${titleOf(parent)}`}>
                          <Icon name="fork" />
                        </span>
                      ) : null}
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
function ComposerTop({ children }: { children?: ReactNode }) {
  const projects = useProjects();
  const myId = useProjectId();
  const folders = projects?.list.filter((p) => p.name !== null) ?? [];
  return (
    <div className="composer-top">
      {children}
      <span className="composer-top-spacer" />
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
