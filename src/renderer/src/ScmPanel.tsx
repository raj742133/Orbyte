// Source control: changes, stage/unstage, commit (amend / undo last), discard, branch picker and Sync/Publish. No force push; pull is fast-forward only.
// Paths and messages come from git / the user and are rendered as plain text.
import { showEditor } from './show-editor';
import { useEffect, useState } from 'react';
import type { GithubIssues, GithubPublishCheck, GithubPulls, GithubRepos } from '../../shared/schemas/github';
import type { GitCommit, GitCommitDetail, GitStash, GitStatus } from '../../shared/schemas/workspace';
import { Icon } from './icons';
import { GitGraph } from './GitGraph';
import { useExt } from './extensions-state';
import { useApi } from './project-api';
import type { WorkspaceStore } from './workspace-store';

type Entry = GitStatus['files'][number];

function Row({ useWs, f, staged }: { useWs: WorkspaceStore; f: Entry; staged: boolean }) {
  const code = staged ? f.index : f.worktree === '?' ? 'U' : f.worktree;
  const name = f.path.slice(f.path.lastIndexOf('/') + 1);
  const { stage, unstage, openFile, showDiff, discard } = useWs.getState();
  return (
    <li className="scm-row">
      <button
        type="button"
        className="scm-file"
        title={f.path}
        onClick={() => void openFile(f.path).then(() => (showDiff(f.path, staged), showEditor()))}
      >
        <span className="scm-name">{name}</span>
        <span className="scm-dir">{f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : ''}</span>
      </button>
      <span className="git-badge" data-status={code} aria-hidden="true">
        {code}
      </span>
      <button
        type="button"
        className="icon-btn"
        aria-label={`${staged ? 'Unstage' : 'Stage'} ${f.path}`}
        title={staged ? 'Unstage' : 'Stage'}
        onClick={() => void (staged ? unstage([f.path]) : stage([f.path]))}
      >
        <Icon name={staged ? 'minus' : 'plus'} />
      </button>
      {!staged && (
        <button type="button" className="icon-btn" aria-label={`Discard changes to ${f.path}`} title="Discard changes" onClick={() => void discard([f.path])}>
          <Icon name="undo" />
        </button>
      )}
    </li>
  );
}

const WARN_TEXT: Record<string, string> = { node_modules: 'dependencies folder', env: 'environment file (may hold secrets)', key: 'key or certificate file', large: 'file over 100 MB' };

function PublishDialog({ useWs, check, onClose }: { useWs: WorkspaceStore; check: GithubPublishCheck; onClose: () => void }) {
  const [name, setName] = useState(check.defaultName);
  const [isPrivate, setPrivate] = useState(true);
  const [err, setErr] = useState('');
  const [working, setWorking] = useState(false);
  const submit = async () => {
    setWorking(true);
    const e = await useWs.getState().publishToGithub({ name: name.trim(), private: isPrivate });
    setWorking(false);
    if (e) setErr(e);
    else onClose();
  };
  return (
    <div className="scm-publish" role="dialog" aria-label="Publish to GitHub">
      <h4 className="scm-group">Publish to GitHub{check.login ? ` as ${check.login}` : ''}</h4>
      <label className="small">
        Repository name
        <input className="scm-branch-input" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} />
      </label>
      <label className="option">
        <input type="checkbox" checked={isPrivate} onChange={(e) => setPrivate(e.target.checked)} />
        <span>Private repository</span>
      </label>
      {check.warnings.length > 0 && (
        <div className="small" role="alert">
          <p>These tracked files would be published. Remove them from git first unless that is intended:</p>
          <ul>
            {check.warnings.slice(0, 8).map((w) => (
              <li key={w.kind + w.path}>
                {w.path} ({WARN_TEXT[w.kind] ?? w.kind})
              </li>
            ))}
          </ul>
        </div>
      )}
      {err && (
        <p className="error" role="alert">
          {err}
        </p>
      )}
      <div className="scm-publish-actions">
        <button type="button" className="scm-commit" disabled={working || !name.trim()} onClick={() => void submit()}>
          {working ? 'Publishing…' : 'Publish'}
        </button>
        <button type="button" className="icon-btn" disabled={working} onClick={onClose}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function SyncBar({ useWs }: { useWs: WorkspaceStore }) {
  const api = useApi();
  const info = useWs((s) => s.gitInfo);
  const busy = useWs((s) => s.gitBusy);
  const note = useWs((s) => s.gitNote);
  const [check, setCheck] = useState<GithubPublishCheck | null>(null);
  const [signedIn, setSignedIn] = useState(false);
  useEffect(() => {
    void api.github.status().then((r) => setSignedIn(r.ok && r.data.phase === 'signedIn'));
  }, [api, info?.remotes.length]);
  const hasUpstream = !!info?.upstream;
  useEffect(() => {
    if (!hasUpstream) return;
    // Quiet background fetch every 5 minutes while the window is focused; never pulls or pushes. Settings → Source control turns it off.
    const id = setInterval(() => {
      if (!document.hasFocus() || useWs.getState().gitBusy !== null) return;
      void api.settings.get().then((r) => {
        if (r.ok && r.data.autoFetch) void useWs.getState().fetchRemote();
      });
    }, 300_000);
    return () => clearInterval(id);
  }, [api, useWs, hasUpstream]);
  if (!info?.isRepo || !info.branch) return null;
  const { sync, pushBranch, fetchRemote } = useWs.getState();
  const noRemote = info.remotes.length === 0;
  const publish = noRemote || !info.upstream;
  const label = publish ? 'Publish Branch' : `Sync Changes${info.behind || info.ahead ? ` ↓${info.behind} ↑${info.ahead}` : ''}`;
  return (
    <div className="scm-sync">
      <button
        type="button"
        className="scm-commit"
        disabled={busy !== null || !info.hasCommits || (noRemote && !signedIn)}
        title={noRemote && !signedIn ? 'Sign in to GitHub in Settings to publish this folder' : !info.hasCommits ? 'Commit something first' : label}
        onClick={() => void (noRemote ? useWs.getState().publishCheck().then(setCheck) : publish ? pushBranch() : sync())}
      >
        {busy === 'sync' || busy === 'push' ? 'Working…' : noRemote ? 'Publish to GitHub' : label}
      </button>
      {check && <PublishDialog useWs={useWs} check={check} onClose={() => setCheck(null)} />}
      {!noRemote && (
        <button type="button" className="icon-btn" aria-label="Fetch" title="Fetch" disabled={busy !== null} onClick={() => void fetchRemote()}>
          <Icon name="refresh" />
        </button>
      )}
      {note && (
        <p className="small" role="status">
          {note}
        </p>
      )}
    </div>
  );
}

function BranchBar({ useWs }: { useWs: WorkspaceStore }) {
  const info = useWs((s) => s.gitInfo);
  const branches = useWs((s) => s.branches);
  const busy = useWs((s) => s.gitBusy);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [err, setErr] = useState('');
  const { loadBranches, checkoutBranch, createBranch } = useWs.getState();
  if (!info?.isRepo || !info.hasCommits) return null;
  const local = branches.filter((b) => !b.remote);
  const done = (e: string | null) => {
    setErr(e ?? '');
    if (e === null) {
      setCreating(false);
      setName('');
    }
  };
  return (
    <div className="scm-branch">
      <select
        aria-label="Branch"
        value={info.branch ?? ''}
        disabled={busy !== null}
        onFocus={() => void loadBranches()}
        onChange={(e) => void checkoutBranch(e.target.value).then((x) => setErr(x ?? ''))}
      >
        {!local.some((b) => b.name === info.branch) && <option value={info.branch ?? ''}>{info.branch ?? '(detached)'}</option>}
        {local.map((b) => (
          <option key={b.name} value={b.name}>
            {b.name}
          </option>
        ))}
      </select>
      <button type="button" className="icon-btn" aria-label="New branch" title="New branch" onClick={() => setCreating((v) => !v)}>
        <Icon name="plus" />
      </button>
      {creating && (
        <input
          className="scm-branch-input"
          aria-label="New branch name"
          placeholder="Branch name, Enter to create"
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && name.trim()) void createBranch(name.trim()).then(done);
            if (e.key === 'Escape') setCreating(false);
          }}
        />
      )}
      {err && (
        <p className="small" role="alert">
          {err}
        </p>
      )}
    </div>
  );
}

function Extras({ useWs, conflicts }: { useWs: WorkspaceStore; conflicts: Entry[] }) {
  const api = useApi();
  const [stashes, setStashes] = useState<GitStash[]>([]);
  const [log, setLog] = useState<GitCommit[]>([]);
  const [detail, setDetail] = useState<GitCommitDetail | null>(null);
  const [showLog, setShowLog] = useState(false);
  const [showGraph, setShowGraph] = useState(false);
  const graphOn = useExt('gitGraph');
  const [note, setNote] = useState('');
  const files = useWs((s) => s.git?.files.length ?? 0);
  const loadStash = () => api.git.stashList().then((r) => setStashes(r.ok ? r.data.stashes : []));
  useEffect(() => {
    void loadStash();
  }, [api, files]);
  useEffect(() => {
    if (showLog) void api.git.log({ limit: 50 }).then((r) => setLog(r.ok ? r.data.commits : []));
  }, [api, showLog]);
  const refresh = () => useWs.getState().refreshGit();
  const act = async (p: Promise<{ ok: boolean; message?: string }>, done: string) => {
    const r = await p;
    setNote(r.ok ? done : r.message || 'That did not work.');
    await refresh();
    await loadStash();
  };
  return (
    <>
      {conflicts.length > 0 && (
        <>
          <h4 className="scm-group">Merge conflicts</h4>
          <ul className="scm-list" aria-label="Merge conflicts">
            {conflicts.map((f) => (
              <li key={f.path} className="scm-row">
                <span className="scm-file" title={f.path}>
                  <span className="scm-name">{f.path}</span>
                </span>
                <button type="button" className="linklike" onClick={() => void act(api.git.resolveConflict({ path: f.path, side: 'ours' }), `Kept your version of ${f.path}.`)}>
                  Accept ours
                </button>
                <button type="button" className="linklike" onClick={() => void act(api.git.resolveConflict({ path: f.path, side: 'theirs' }), `Took the incoming version of ${f.path}.`)}>
                  Accept theirs
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      <h4 className="scm-group">
        Stashes
        <button type="button" className="icon-btn" aria-label="Stash changes" title="Stash changes (includes untracked files)" disabled={files === 0} onClick={() => void act(api.git.stashPush({}), 'Changes stashed.')}>
          <Icon name="plus" />
        </button>
      </h4>
      {stashes.length === 0 ? (
        <p className="muted small">No stashes.</p>
      ) : (
        <ul className="scm-list" aria-label="Stashes">
          {stashes.map((st) => (
            <li key={st.index} className="scm-row">
              <span className="scm-file" title={st.message}>
                <span className="scm-name">{st.message || `stash@{${st.index}}`}</span>
              </span>
              <button type="button" className="linklike" onClick={() => void act(api.git.stashPop({ index: st.index }), 'Stash applied.')}>
                Pop
              </button>
              <button type="button" className="linklike" onClick={() => void act(api.git.stashDrop({ index: st.index }), 'Stash dropped.')}>
                Drop
              </button>
            </li>
          ))}
        </ul>
      )}
      <h4 className="scm-group">
        <button type="button" className="linklike" aria-expanded={showLog} onClick={() => setShowLog((v) => !v)}>
          <Icon name={showLog ? 'chevronDown' : 'chevronRight'} /> History
        </button>
      </h4>
      {showLog && (
        <ul className="scm-list" aria-label="History">
          {log.length === 0 && <li className="muted small">No commits.</li>}
          {log.map((c) => (
            <li key={c.hash} className="scm-row">
              <button type="button" className="scm-file" title={`${c.author} · ${c.date}`} onClick={() => void api.git.show({ hash: c.hash }).then((r) => setDetail(r.ok ? r.data : null))}>
                <span className="scm-name">{c.subject}</span>
                <span className="scm-dir">{c.short}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {graphOn && (
        <>
          <h4 className="scm-group">
            <button type="button" className="linklike" aria-expanded={showGraph} onClick={() => setShowGraph((v) => !v)}>
              <Icon name={showGraph ? 'chevronDown' : 'chevronRight'} /> Git Graph
            </button>
          </h4>
          {showGraph && <GitGraph onShow={(hash) => void api.git.show({ hash }).then((r) => setDetail(r.ok ? r.data : null))} />}
        </>
      )}
      {detail && (
        <div role="dialog" aria-label="Commit detail">
          <button type="button" className="linklike" onClick={() => setDetail(null)}>
            Close
          </button>
          <pre className="small" style={{ whiteSpace: 'pre-wrap', maxHeight: 260, overflow: 'auto' }}>
            {detail.diff}
            {detail.truncated ? '\n… truncated' : ''}
          </pre>
        </div>
      )}
      {note && (
        <p className="small" role="status">
          {note}
        </p>
      )}
    </>
  );
}

function GithubPanel() {
  const api = useApi();
  const [open, setOpen] = useState(false);
  const [pulls, setPulls] = useState<GithubPulls['items']>([]);
  const [issues, setIssues] = useState<GithubIssues['items']>([]);
  const [more, setMore] = useState({ pulls: false, issues: false });
  const [pages, setPages] = useState({ pulls: 1, issues: 1 });
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  // A description from this branch's commits (the ones the default branch does not have). Editable before opening.
  const fillFromCommits = async () => {
    const r = await api.git.log({ limit: 50, sinceDefault: true });
    if (!r.ok) return setNote(r.message);
    if (!r.data.commits.length) return setNote('No commits on this branch that the default branch does not already have.');
    const cs = [...r.data.commits].reverse();
    if (!title.trim()) setTitle(cs.length === 1 ? cs[0]!.subject : cs[cs.length - 1]!.subject);
    setBody(`## Changes\n\n${cs.map((c) => `- ${c.subject}`).join('\n')}\n`);
  };
  const [draft, setDraft] = useState(true);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const load = async () => {
    const [p, i] = await Promise.all([api.github.pulls({}), api.github.issues({})]);
    setNote(!p.ok ? p.message : !i.ok ? i.message : '');
    setPulls(p.ok ? p.data.items : []);
    setIssues(i.ok ? i.data.items : []);
    setMore({ pulls: p.ok && p.data.more, issues: i.ok && i.data.more });
    setPages({ pulls: 1, issues: 1 });
  };
  const loadMore = async (kind: 'pulls' | 'issues') => {
    const page = pages[kind] + 1;
    if (kind === 'pulls') {
      const r = await api.github.pulls({ page });
      if (!r.ok) return setNote(r.message);
      setPulls((v) => [...v, ...r.data.items.filter((x) => !v.some((y) => y.number === x.number))]);
      setMore((m) => ({ ...m, pulls: r.data.more }));
    } else {
      const r = await api.github.issues({ page });
      if (!r.ok) return setNote(r.message);
      setIssues((v) => [...v, ...r.data.items.filter((x) => !v.some((y) => y.number === x.number))]);
      setMore((m) => ({ ...m, issues: r.data.more }));
    }
    setPages((p) => ({ ...p, [kind]: page }));
  };
  const openItem = async (url: string) => {
    const r = await api.github.openUrl({ url });
    if (!r.ok) setNote(r.message);
  };
  useEffect(() => {
    if (open) void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const create = async () => {
    setBusy(true);
    const r = await api.github.createPull({ title: title.trim(), draft, ...(body.trim() ? { body: body.trim() } : {}) });
    setBusy(false);
    if (!r.ok) return setNote(r.message);
    if (r.data.cancelled) return setNote('Cancelled.');
    setTitle('');
    setBody('');
    setNote('Pull request opened.');
    if (r.data.url) void openItem(r.data.url);
    void load();
  };
  return (
    <>
      <h4 className="scm-group">
        <button type="button" className="linklike" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          <Icon name={open ? 'chevronDown' : 'chevronRight'} /> Pull requests &amp; issues
        </button>
      </h4>
      {open && (
        <>
          <input className="scm-message" aria-label="Pull request title" placeholder="Title for a new pull request from this branch" value={title} onChange={(e) => setTitle(e.target.value)} />
          <textarea className="scm-message pr-body" aria-label="Pull request description" placeholder="Description (optional)" rows={4} value={body} onChange={(e) => setBody(e.target.value)} />
          <div className="pr-tools">
            <button type="button" className="linklike small" onClick={() => void fillFromCommits()}>
              Fill from this branch's commits
            </button>
            <label className="small">
              <input type="checkbox" checked={draft} onChange={(e) => setDraft(e.target.checked)} /> Draft
            </label>
          </div>
          <button type="button" className="scm-commit" disabled={busy || !title.trim()} onClick={() => void create()}>
            Open pull request
          </button>
          <ul className="scm-list" aria-label="Open pull requests">
            {pulls.length === 0 && <li className="muted small">No open pull requests.</li>}
            {pulls.map((p) => (
              <li key={p.number} className="scm-row" title={`${p.head} → ${p.base}`}>
                <button type="button" className="linklike scm-name" aria-label={`Open pull request ${p.number} on GitHub`} onClick={() => void openItem(p.url)}>
                  #{p.number} {p.title}
                </button>
                <span className="scm-dir">
                  {p.checks ? (
                    <span className={`pr-checks pr-checks-${p.checks}`} title={`CI checks: ${p.checks}`}>
                      {p.checks === 'passed' ? '✓ checks' : p.checks === 'failed' ? '✗ checks' : '… checks'}
                    </span>
                  ) : null}
                  {p.draft ? 'draft · ' : ''}
                  {p.author}
                </span>
              </li>
            ))}
          </ul>
          {more.pulls && (
            <button type="button" className="linklike small" onClick={() => void loadMore('pulls')}>
              Load more pull requests
            </button>
          )}
          <ul className="scm-list" aria-label="Open issues">
            {issues.length === 0 && <li className="muted small">No open issues.</li>}
            {issues.map((i) => (
              <li key={i.number} className="scm-row">
                <button type="button" className="linklike scm-name" aria-label={`Open issue ${i.number} on GitHub`} onClick={() => void openItem(i.url)}>
                  #{i.number} {i.title}
                </button>
                <span className="scm-dir">{i.labels.join(', ') || i.author}</span>
              </li>
            ))}
          </ul>
          {more.issues && (
            <button type="button" className="linklike small" onClick={() => void loadMore('issues')}>
              Load more issues
            </button>
          )}
        </>
      )}
      {note && (
        <p className="small" role="status">
          {note}
        </p>
      )}
    </>
  );
}

function CloneBox() {
  const api = useApi();
  const [url, setUrl] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [repos, setRepos] = useState<GithubRepos['items'] | null>(null);
  const browse = async () => {
    const r = await api.github.repos();
    if (!r.ok) return setNote(r.message);
    setNote(r.data.items.length ? '' : 'No repositories found on your account.');
    setRepos(r.data.items);
  };
  const go = async () => {
    if (!url.trim() || busy) return;
    setBusy(true);
    setNote('');
    const r = await api.github.clone({ url: url.trim() });
    setBusy(false);
    if (!r.ok) setNote(r.message || 'Clone failed.');
    else setNote(r.data.cancelled ? 'Clone cancelled.' : `Cloned to ${r.data.path}. Use Open Folder to start working in it.`);
  };
  return (
    <section className="scm" aria-label="Clone repository">
      <h3 className="scm-title">Clone from GitHub</h3>
      <input className="scm-message" aria-label="Repository URL" placeholder="https://github.com/owner/repo" value={url} onChange={(e) => setUrl(e.target.value)} />
      <button type="button" className="linklike small" onClick={() => void browse()}>
        Browse my repositories
      </button>
      {repos && repos.length > 0 && (
        <select className="scm-message" aria-label="Your repositories" value="" onChange={(e) => e.target.value && setUrl(e.target.value)}>
          <option value="">Pick a repository…</option>
          {repos.map((r) => (
            <option key={r.fullName} value={r.url} title={r.description}>
              {r.fullName}
              {r.isPrivate ? ' (private)' : ''}
            </option>
          ))}
        </select>
      )}
      <p className="muted small">You will pick the parent folder next. Uses your GitHub sign-in for private repositories.</p>
      <button type="button" className="scm-commit" disabled={busy || !url.trim()} onClick={() => void go()}>
        {busy ? 'Cloning…' : 'Clone'}
      </button>
      {note && (
        <p className="small" role="status">
          {note}
        </p>
      )}
    </section>
  );
}

const DRAFT_NOTICE_KEY = 'orbyte:scm-draft-notice-seen';

/** AI commit message (R48). Drafts into the text box only; the diff is sent to the chosen provider on each click. */
function DraftMessage({ hasChanges, onDraft }: { hasChanges: boolean; onDraft: (message: string) => void }) {
  const api = useApi();
  const [provider, setProvider] = useState<{ id: string; label: string } | null | undefined>(undefined);
  const [running, setRunning] = useState(false);
  const [note, setNote] = useState('');
  const [seen, setSeen] = useState(() => {
    try {
      return localStorage.getItem(DRAFT_NOTICE_KEY) === '1';
    } catch {
      return false;
    }
  });
  useEffect(() => {
    void api.providers.list().then((r) => {
      const p = r.ok ? r.data.find((x) => (x.kind === 'agent-cli' || x.kind === 'claude-code') && x.enabled) : undefined;
      setProvider(p ? { id: p.id, label: p.label } : null);
    });
  }, [api]);
  const draft = async () => {
    if (!provider || running) return;
    setRunning(true);
    setNote('');
    const r = await api.scm.draftCommit({ providerId: provider.id, confirm: true });
    setRunning(false);
    if (!r.ok) return setNote(r.message || 'Could not draft a message.');
    if (r.data.cancelled) return setNote('Cancelled.');
    try {
      localStorage.setItem(DRAFT_NOTICE_KEY, '1');
    } catch {
      /* the notice just shows again */
    }
    setSeen(true);
    onDraft(r.data.message);
    const bits = [`Draft from ${r.data.source} changes (${r.data.files} file${r.data.files === 1 ? '' : 's'}) by ${r.data.providerLabel}. Edit it before committing.`];
    if (r.data.truncated) bits.push('The diff was cut to fit the size limit.');
    if (r.data.excluded.length) bits.push(`Not sent: ${r.data.excluded.map((e) => `${e.path} (${e.reason})`).join(', ')}.`);
    setNote(bits.join(' '));
  };
  const reason = provider === null ? 'Add or enable a Claude Code or Antigravity CLI provider in Settings to draft messages.' : !hasChanges ? 'No changes to describe.' : '';
  return (
    <div className="scm-more">
      <button
        type="button"
        className="linklike"
        disabled={running || provider === undefined || provider === null || !hasChanges}
        title={reason || `Draft a commit message from your changes with ${provider?.label ?? 'your provider'}`}
        onClick={() => void draft()}
      >
        {running ? 'Drafting…' : 'Draft message with AI'}
      </button>
      {running && (
        <button type="button" className="linklike" onClick={() => void api.scm.draftCancel()}>
          Cancel
        </button>
      )}
      {!seen && provider && (
        <p className="small" role="note">
          Sends your staged diff (or unstaged if nothing is staged) to {provider.label}. Secret-looking and binary files are left out.
        </p>
      )}
      {reason && !running && <p className="small">{reason}</p>}
      {note && (
        <p className="small" role="status">
          {note}
        </p>
      )}
    </div>
  );
}

export function ScmPanel({ useWs }: { useWs: WorkspaceStore }) {
  const git = useWs((s) => s.git);
  useEffect(() => {
    void useWs.getState().refreshGit();
  }, [useWs]);
  const [message, setMessage] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  if (!git?.isRepo) return <CloneBox />;
  const conflicted = (f: Entry) => f.index === 'U' || f.worktree === 'U';
  // Porcelain v2 uses '.' for "unchanged"; '??' is an untracked file (staging it adds it).
  const has = (c: string) => c !== '.' && c.trim() !== '';
  const staged = git.files.filter((f) => has(f.index) && f.index !== '?' && !conflicted(f));
  const changes = git.files.filter((f) => has(f.worktree) && !conflicted(f));
  const conflicts = git.files.filter(conflicted);
  const { stage, unstage, commit, discard, amend, undoCommit } = useWs.getState();

  const submit = async () => {
    if (!message.trim() || !staged.length || busy) return;
    setBusy(true);
    const err = await commit(message);
    setBusy(false);
    if (err === null) {
      setMessage('');
      setNote('Committed.');
    } else setNote(err);
  };

  return (
    <section className="scm" aria-label="Source control">
      <BranchBar useWs={useWs} />
      <textarea
        className="scm-message"
        aria-label="Commit message"
        placeholder="Message (Ctrl+Enter to commit)"
        rows={2}
        value={message}
        onChange={(e) => {
          setMessage(e.target.value);
          setNote('');
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            void submit();
          }
        }}
      />
      <DraftMessage hasChanges={staged.length > 0 || changes.length > 0} onDraft={(m) => { setMessage(m); setNote(''); }} />
      <button type="button" className="scm-commit" disabled={busy || !message.trim() || !staged.length} onClick={() => void submit()}>
        Commit{staged.length ? ` (${staged.length})` : ''}
      </button>
      <div className="scm-more">
        <button
          type="button"
          className="linklike"
          title="Replace the last commit with what is staged and the message above (empty message keeps the old one)"
          onClick={() => void amend(message.trim() || undefined).then((e) => (e === null ? (setMessage(''), setNote('Amended.')) : setNote(e)))}
        >
          Amend last
        </button>
        <button type="button" className="linklike" title="Undo the last commit and keep its changes staged" onClick={() => void undoCommit().then((e) => setNote(e ?? 'Last commit undone; changes are staged.'))}>
          Undo last commit
        </button>
      </div>
      {note && (
        <p className="small" role="status">
          {note}
        </p>
      )}
      <SyncBar useWs={useWs} />
      {staged.length > 0 && (
        <>
          <h4 className="scm-group">
            Staged changes
            <button type="button" className="icon-btn" aria-label="Unstage all" title="Unstage all" onClick={() => void unstage(staged.map((f) => f.path))}>
              <Icon name="minus" />
            </button>
          </h4>
          <ul className="scm-list" aria-label="Staged changes">
            {staged.map((f) => (
              <Row key={`s:${f.path}`} useWs={useWs} f={f} staged />
            ))}
          </ul>
        </>
      )}
      <h4 className="scm-group">
        Changes
        {changes.length > 0 && (
          <>
            <button type="button" className="icon-btn" aria-label="Discard all changes" title="Discard all changes" onClick={() => void discard(changes.map((f) => f.path))}>
              <Icon name="undo" />
            </button>
            <button type="button" className="icon-btn" aria-label="Stage all" title="Stage all" onClick={() => void stage(changes.map((f) => f.path))}>
              <Icon name="plus" />
            </button>
          </>
        )}
      </h4>
      {changes.length === 0 ? (
        <p className="muted small">No changes.</p>
      ) : (
        <ul className="scm-list" aria-label="Changes">
          {changes.map((f) => (
            <Row key={`w:${f.path}`} useWs={useWs} f={f} staged={false} />
          ))}
        </ul>
      )}
      <Extras useWs={useWs} conflicts={conflicts} />
      <GithubPanel />
    </section>
  );
}
