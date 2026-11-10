// Source control: staged and unstaged changes, stage/unstage per file or all, and commit. No push, pull or discard.
// Paths and messages come from git / the user and are rendered as plain text.
import { useState } from 'react';
import type { GitStatus } from '../../shared/schemas/workspace';
import type { WorkspaceStore } from './workspace-store';

type Entry = GitStatus['files'][number];

function Row({ useWs, f, staged }: { useWs: WorkspaceStore; f: Entry; staged: boolean }) {
  const code = staged ? f.index : f.worktree === '?' ? 'U' : f.worktree;
  const name = f.path.slice(f.path.lastIndexOf('/') + 1);
  const { stage, unstage, openFile, showDiff } = useWs.getState();
  return (
    <li className="scm-row">
      <button
        type="button"
        className="scm-file"
        title={f.path}
        onClick={() => void openFile(f.path).then(() => showDiff(f.path, staged))}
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
        {staged ? '−' : '+'}
      </button>
    </li>
  );
}

export function ScmPanel({ useWs }: { useWs: WorkspaceStore }) {
  const git = useWs((s) => s.git);
  const [message, setMessage] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  if (!git?.isRepo) return null;
  const conflicted = (f: Entry) => f.index === 'U' || f.worktree === 'U';
  // Porcelain v2 uses '.' for "unchanged"; '??' is an untracked file (staging it adds it).
  const has = (c: string) => c !== '.' && c.trim() !== '';
  const staged = git.files.filter((f) => has(f.index) && f.index !== '?' && !conflicted(f));
  const changes = git.files.filter((f) => has(f.worktree) && !conflicted(f));
  const { stage, unstage, commit } = useWs.getState();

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
      <h3 className="scm-title">Source control</h3>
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
      <button type="button" className="scm-commit" disabled={busy || !message.trim() || !staged.length} onClick={() => void submit()}>
        Commit{staged.length ? ` (${staged.length})` : ''}
      </button>
      {note && (
        <p className="small" role="status">
          {note}
        </p>
      )}
      {staged.length > 0 && (
        <>
          <h4 className="scm-group">
            Staged changes
            <button type="button" className="icon-btn" aria-label="Unstage all" title="Unstage all" onClick={() => void unstage(staged.map((f) => f.path))}>
              −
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
          <button type="button" className="icon-btn" aria-label="Stage all" title="Stage all" onClick={() => void stage(changes.map((f) => f.path))}>
            +
          </button>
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
    </section>
  );
}
