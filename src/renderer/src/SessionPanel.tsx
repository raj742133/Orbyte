// The "session" side panel, modelled on the Claude app's: Environment (computer, folder, branch, Instructions, Memory),
// Context, Connectors, Outputs, Changes and Background tasks. Everything is read through the project's
// scoped IPC bridge; instructions are plain project files (CLAUDE.md, CLAUDE.local.md) written with a hash check.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useApi, useProjectId } from './project-api';
import { chatPaths, getOpenChat, subscribeOpenChat } from './open-chat';
import { ContextPanel } from './ContextPanel';
import { Icon, type IconName } from './icons';
import { ProviderLogo } from './provider-logos';
import { toast } from './Toast';
import { kfmt } from './UsageMeters';
import type { UsageEvent } from '../../shared/ipc/api';
import type { WorkspaceStore } from './workspace-store';

type Git = { isRepo: boolean; branch: string | null; files: { path: string; index: string; worktree: string }[] };
type Task = { id: string; title?: string; status: string; updatedAt: number };
type Provider = { id: string; label: string; kind: string; enabled: boolean };

export type InstructionScope = 'shared' | 'personal';
/** Shared instructions are committed with the project; personal ones stay on this machine. */
export const INSTRUCTION_FILE: Record<InstructionScope, string> = { shared: 'CLAUDE.md', personal: 'CLAUDE.local.md' };
export const isNewFile = (s: { index: string; worktree: string }) => s.worktree === '?' || s.index === 'A';
export const lineCount = (t: string) => (t === '' ? 0 : t.split('\n').length - (t.endsWith('\n') ? 1 : 0));
export function contextPercent(u?: Pick<UsageEvent, 'contextTokens' | 'contextWindow'>): number | null {
  if (!u?.contextTokens || !u.contextWindow) return null;
  return Math.max(1, Math.min(100, Math.round((u.contextTokens / u.contextWindow) * 100)));
}
// Collapsible sections: the folded ones are remembered (one UI preference for every project).
const FOLDS_KEY = 'orbyte:session-folds';
function loadFolds(): Set<string> {
  try {
    const v = JSON.parse(localStorage.getItem(FOLDS_KEY) ?? '[]') as unknown;
    return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}
function Section({ id, title, folds, toggle, extra, children }: { id: string; title: string; folds: Set<string>; toggle(id: string): void; extra?: ReactNode; children: ReactNode }) {
  const folded = folds.has(id);
  return (
    <div className="sp-section" data-folded={folded ? '' : undefined}>
      <div className="sp-h-row">
        <h3 className="sp-h">
          <button type="button" className="sp-fold" aria-expanded={!folded} aria-controls={`sp-sec-${id}`} onClick={() => toggle(id)}>
            <Icon name="chevronDown" />
            {title}
          </button>
        </h3>
        {folded ? null : extra}
      </div>
      {folded ? null : (
        <div className="sp-body" id={`sp-sec-${id}`}>
          {children}
        </div>
      )}
    </div>
  );
}
const SHOW_MAX = 50;
const ago = (t: number, now = Date.now()) => {
  const s = Math.max(0, Math.round((now - t) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : s < 86400 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`;
};
const ACTIVE = new Set(['queued', 'running', 'awaiting-approval']);
// Same words as the Assistant's chat list, not the raw status ids.
const STATUS_TEXT: Record<string, string> = { queued: 'Queued', running: 'Working', 'awaiting-approval': 'Waiting for approval', completed: 'Done', failed: 'Failed', cancelled: 'Cancelled' };
const statusText = (s: string) => STATUS_TEXT[s] ?? s;

function Modal({ title, onClose, back, children }: { title: string; onClose: () => void; back?: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => ref.current?.focus(), []);
  // Listen on the document: focus can leave the dialog (a button that disables itself), and Escape must still close it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="sp-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={ref} tabIndex={-1} className="sp-modal" role="dialog" aria-modal="true" aria-label={title}>
        <div className="sp-modal-head">
          {back ? (
            <button type="button" className="icon-btn" aria-label="Back" onClick={back}>
              <Icon name="chevronLeft" />
            </button>
          ) : null}
          <h3>{title}</h3>
          <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
            <Icon name="x" />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

function InstructionsDialog({ folder, onClose }: { folder: string; onClose: () => void }) {
  const api = useApi();
  const [scope, setScope] = useState<InstructionScope>('shared');
  const [text, setText] = useState('');
  const [saved, setSaved] = useState('');
  const [hash, setHash] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const [ready, setReady] = useState(false); // the editor is locked until the file has been read, so a late read cannot overwrite typing
  const path = INSTRUCTION_FILE[scope];
  const load = useCallback(async () => {
    setReady(false);
    const r = await api.workspace.read({ path });
    setReady(true);
    if (r.ok) {
      setText(r.data.content);
      setSaved(r.data.content);
      setHash(r.data.hash);
      setErr('');
    } else if (r.code === 'NOT_FOUND') {
      setText('');
      setSaved('');
      setHash(null);
      setErr('');
    } else setErr(r.message);
  }, [api, path]);
  useEffect(() => void load(), [load]);
  const save = async () => {
    const w = await api.workspace.write({ path, content: text, expectedHash: hash });
    if (w.ok) {
      setSaved(text);
      setHash(w.data.hash);
      setErr('');
      toast(`Saved ${path}.`);
    } else setErr(w.code === 'CONFLICT' ? `${path} changed on disk. Reload it before saving.` : w.message);
  };
  return (
    <Modal title={`Instructions for ${folder}`} onClose={onClose}>
      <div className="sp-seg" role="tablist" aria-label="Who the instructions apply to">
        {(['shared', 'personal'] as const).map((s) => (
          <button key={s} type="button" role="tab" aria-selected={scope === s} className="sp-seg-btn" onClick={() => setScope(s)}>
            {s === 'shared' ? 'Everyone on this project' : 'Only me'}
          </button>
        ))}
      </div>
      <p className="small muted">{scope === 'shared' ? 'Shared with teammates once committed.' : 'Stays on this computer. Add CLAUDE.local.md to .gitignore so it is not committed.'}</p>
      <textarea className="sp-editor" disabled={!ready} aria-label={`${path} content`} spellCheck={false} value={text} onChange={(e) => setText(e.target.value)} />
      {err ? <p className="small composer-note" role="alert">{err}</p> : null}
      <div className="sp-modal-foot">
        <span className="small muted"><code>{path}</code> · {lineCount(text)} lines</span>
        <button type="button" className="btn small" disabled={text === saved} onClick={() => void save()}>
          Save
        </button>
      </div>
    </Modal>
  );
}

function Row({ icon, label, value, onClick, title, aria }: { icon: IconName; label: string; value?: ReactNode; onClick?: () => void; title?: string; aria?: string }) {
  const body = (
    <>
      <span className="sp-ico"><Icon name={icon} /></span>
      <span className="sp-label">{label}</span>
      {value !== undefined ? <span className="sp-value muted small">{value}</span> : null}
    </>
  );
  return onClick ? (
    <button type="button" className="sp-row sp-row-btn" onClick={onClick} title={title} aria-label={aria}>
      {body}
    </button>
  ) : (
    <div className="sp-row" title={title}>{body}</div>
  );
}

export function SessionPanel({ useWs }: { useWs: WorkspaceStore }) {
  const api = useApi();
  const info = useWs((s) => s.info);
  const [git, setGit] = useState<Git | null>(null);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [usage, setUsage] = useState<UsageEvent | undefined>();
  const [dialog, setDialog] = useState<null | 'instructions' | 'memory'>(null);
  const [menu, setMenu] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [onlySession, setOnlySession] = useState(false);
  const sessionPaths = useWs((s) => s.sessionPaths);
  // With a chat open, "This chat" means the files that chat changed; otherwise everything the assistant changed since start.
  const pid = useProjectId();
  const openId = useSyncExternalStore(subscribeOpenChat, () => getOpenChat(pid));
  const [inChat, setInChat] = useState<string[] | null>(null);
  useEffect(() => {
    if (!onlySession || !openId) return setInChat(null);
    let live = true;
    void api.tasks.export({ taskId: openId }).then((r) => live && setInChat(r.ok ? chatPaths(r.data) : []));
    return () => {
      live = false;
    };
  }, [api, onlySession, openId, git]);

  const refresh = useCallback(async () => {
    const [g, t] = await Promise.all([api.git.status(), api.tasks.list()]);
    setGit(g.ok ? g.data : null);
    if (t.ok) setTasks([...t.data].sort((a, b) => b.updatedAt - a.updatedAt));
    setNow(Date.now());
  }, [api]);
  useEffect(() => {
    void refresh();
  }, [refresh, info?.root]);
  useEffect(() => {
    void api.providers.list().then((r) => setProviders(r.ok ? r.data : []));
  }, [api]);
  useEffect(() => {
    const offs = [
      api.events?.on('workspace:changed', () => void refresh()),
      api.events?.on('tasks:progress', (e) => !e.partial && void refresh()),
      api.events?.on('tasks:usage', (u) => setUsage((cur) => (!cur || u.contextTokens !== undefined || u.at >= cur.at ? { ...cur, ...u } : cur))),
    ];
    const t = setInterval(() => void refresh(), 10000);
    return () => {
      offs.forEach((o) => o?.());
      clearInterval(t);
    };
  }, [api, refresh]);

  const folder = info?.name ?? null;
  const files = git?.files ?? [];
  const outputs = files.filter(isNewFile);
  const allChanges = files.filter((f) => !isNewFile(f));
  const scope = openId && inChat ? inChat : sessionPaths;
  const changes = onlySession ? allChanges.filter((f) => scope.includes(f.path)) : allChanges;
  const running = tasks.filter((t) => ACTIVE.has(t.status));
  const recent = tasks.filter((t) => !ACTIVE.has(t.status)).slice(0, 4);
  const pct = contextPercent(usage);
  const copyBranch = () => {
    setMenu(false);
    if (git?.branch) void navigator.clipboard?.writeText(git.branch).then(() => toast('Copied branch name.')).catch(() => undefined);
  };

  const [folds, setFolds] = useState(loadFolds);
  const toggle = (id: string) =>
    setFolds((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      try {
        localStorage.setItem(FOLDS_KEY, JSON.stringify([...next]));
      } catch {
        /* a preference */
      }
      return next;
    });
  const sec = { folds, toggle };

  return (
    <section className="session-panel" aria-label="Session">
      <Section id="environment" title="Environment" {...sec}>
      <Row icon="cpu" label="This computer" />
      <Row icon="folder" label={folder ?? 'No folder open'} value={info?.root} title={info?.root} />
      {git?.isRepo && git.branch ? (
        <div className="sp-menu-wrap">
          <Row icon="gitBranch" label={git.branch} onClick={() => setMenu((m) => !m)} aria="Branch menu" />
          {menu ? (
            <div className="sp-menu" role="menu" onKeyDown={(e) => e.key === 'Escape' && setMenu(false)}>
              <button type="button" role="menuitem" className="sp-menu-item" onClick={copyBranch}>Copy branch name</button>
            </div>
          ) : null}
        </div>
      ) : null}
      <Row icon="fileText" label="Instructions" onClick={folder ? () => setDialog('instructions') : undefined} title={folder ? 'Edit CLAUDE.md' : 'Open a folder first'} />
      <Row icon="sparkles" label="Memory" onClick={folder ? () => setDialog('memory') : undefined} title={folder ? 'Project memory' : 'Open a folder first'} />
      </Section>

      <Section id="context" title="Context" {...sec}>
      <div className="sp-ctx" role="group" aria-label="Context">
        {pct === null ? (
          <span className="muted small">Shows after the first run.</span>
        ) : (
          <>
            <div className="meter-bar" role="progressbar" aria-label="Context used" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} data-level={pct >= 90 ? 'high' : pct >= 70 ? 'mid' : 'low'}>
              <span style={{ width: `${pct}%` }} />
            </div>
            <span className="small muted">{pct}% · {kfmt(usage!.contextTokens!)} / {kfmt(usage!.contextWindow!)}</span>
          </>
        )}
      </div>
      </Section>

      <Section id="connectors" title="Connectors" {...sec}>
      {providers.length ? (
        <ul className="sp-list">
          {providers.map((p) => (
            <li key={p.id} className="sp-item">
              {p.kind === 'claude-code' || p.kind === 'agent-cli' ? <ProviderLogo kind={p.kind} size="sm" /> : <Icon name="plug" />}
              <span>{p.label}</span>
              <span className="small muted">{p.enabled ? 'on' : 'off'}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="small muted">No providers set up. Add one in Settings.</p>
      )}
      </Section>

      <Section id="outputs" title="Outputs" {...sec}>
      {outputs.length ? (
        <ul className="sp-list">
          {outputs.slice(0, SHOW_MAX).map((f) => (
            <li key={f.path} className="sp-item">
              <Icon name="file" />
              <button type="button" className="linklike sp-path" title={f.path} onClick={() => void useWs.getState().followChange(f.path)}>{f.path}</button>
            </li>
          ))}
          {outputs.length > SHOW_MAX ? <li className="small muted">+{outputs.length - SHOW_MAX} more</li> : null}
        </ul>
      ) : (
        <p className="small muted">New files appear here.</p>
      )}
      </Section>

      <Section
        id="changes"
        title={changes.length ? `Changes · ${changes.length}` : 'Changes'}
        {...sec}
        extra={
          git?.isRepo ? (
            <div className="sp-seg" role="group" aria-label="Show changes">
              <button type="button" aria-pressed={!onlySession} onClick={() => setOnlySession(false)}>All</button>
              <button type="button" aria-pressed={onlySession} title={openId ? 'Only files the open chat changed' : 'Only files the assistant changed since Orbyte started'} onClick={() => setOnlySession(true)}>{openId ? 'This chat' : 'This session'}</button>
            </div>
          ) : null
        }
      >
      {changes.length ? (
        <ul className="sp-list">
          {changes.slice(0, SHOW_MAX).map((f) => (
            <li key={f.path} className="sp-item">
              <span className="sp-badge" aria-hidden="true">{(f.worktree.trim() || f.index.trim() || 'M').slice(0, 1)}</span>
              <button type="button" className="linklike sp-path" title={f.path} onClick={() => void useWs.getState().followChange(f.path)}>{f.path}</button>
            </li>
          ))}
          {changes.length > SHOW_MAX ? <li className="small muted">+{changes.length - SHOW_MAX} more (see the Git tab)</li> : null}
        </ul>
      ) : (
        <p className="small muted">{!git?.isRepo ? 'Not a git repository.' : onlySession && allChanges.length ? 'The assistant has not changed any of these files this session.' : 'Working tree is clean.'}</p>
      )}
      </Section>

      <Section id="tasks" title="Background tasks" {...sec}>
      {running.length + recent.length ? (
        <ul className="sp-list">
          {[...running, ...recent].map((t) => (
            <li key={t.id} className="sp-item">
              <span className="sp-dot" data-status={t.status} aria-hidden="true" />
              <span className="sp-path" title={t.title}>{t.title || 'Untitled chat'}</span>
              <span className="small muted sp-when">{ACTIVE.has(t.status) ? statusText(t.status) : `${statusText(t.status)} · ${ago(t.updatedAt, now)}`}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="small muted">Nothing running.</p>
      )}
      </Section>

      {dialog === 'instructions' && folder ? <InstructionsDialog folder={folder} onClose={() => setDialog(null)} /> : null}
      {dialog === 'memory' ? (
        <Modal title="Memory" onClose={() => setDialog(null)}>
          <ContextPanel folder={folder} />
        </Modal>
      ) : null}
    </section>
  );
}
