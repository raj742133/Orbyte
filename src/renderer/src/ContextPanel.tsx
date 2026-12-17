// Project memory (OUC-1). Everything shown or edited here goes through context:* IPC; the renderer never sees a path.
// Edits become proposals; nothing reaches a run until the user approves the diff. Memory text is untrusted data.
import { Button } from '@astryxdesign/core/Button';
import { useCallback, useEffect, useState } from 'react';
import { useApi } from './project-api';
import { Icon } from './icons';
import { toast } from './Toast';
import type { ContextFileName, ContextProposal, ContextStatus, ProjectionPlan } from '../../shared/schemas/context';

type Entry = { sha256: string; approvedAt: number; source: string; current: boolean };
type Preview = { parts: { name: string; chars: number }[]; dropped: string[]; flags: string[]; blocked: string | null; text: string; budget?: number | null };
const MCP_EXE = '%LOCALAPPDATA%\\Programs\\Orbyte\\orbyte.exe';
const MCP_CLAUDE = 'claude mcp add --scope local orbyte-memory -- "$env:LOCALAPPDATA\\Programs\\Orbyte\\orbyte.exe" --mcp-memory';
/** Per-file budgets, as the Rust side sets them (context/mod.rs file_budget). */
const FILE_BUDGET: Record<string, number> = { 'PROJECT.md': 6000, 'DECISIONS.md': 12000, 'STATE.md': 4000 };

/** Memory health: how full each file and the per-run digest are, and what that means. */
export function memoryHealth(files: { name: string; chars: number }[], preview: Preview | null): { level: 'ok' | 'full' | 'over'; note: string; rows: { name: string; chars: number; budget: number }[] } {
  const budget = preview?.budget ?? 8000;
  const sent = preview?.text.length ?? 0;
  const rows = [...files.map((f) => ({ name: f.name.replace('.md', ''), chars: f.chars, budget: FILE_BUDGET[f.name] ?? 4000 })), { name: 'Per run', chars: sent, budget }];
  const condensed = preview?.parts.filter((p) => p.name.endsWith('(condensed)')).map((p) => p.name.replace(' (condensed)', '')) ?? [];
  const dropped = preview?.dropped ?? [];
  if (preview?.blocked || dropped.length || condensed.length || rows.some((x) => x.chars > x.budget)) {
    const what = [condensed.length ? `condensed: ${condensed.join(', ')}` : '', dropped.length ? `left out: ${dropped.join(', ')}` : ''].filter(Boolean).join('; ');
    return { level: 'over', note: preview?.blocked ?? `Over budget${what ? ` (${what})` : ''}. Shorten the largest file, or move old notes out of STATE.md.`, rows };
  }
  if (rows.some((x) => x.chars > x.budget * 0.8)) return { level: 'full', note: 'Getting full. Agents still get everything; trim soon to keep it that way.', rows };
  return { level: 'ok', note: 'Healthy. Every run gets the whole approved memory.', rows };
}

const FILES: ContextFileName[] = ['PROJECT.md', 'DECISIONS.md', 'STATE.md'];
const STATE_LABEL = { approved: 'Approved', 'changed-outside': 'Changed outside Orbyte', missing: 'Missing' } as const;

export function ContextPanel({ folder = null }: { /** The project's open folder name; a change re-reads the memory status. */ folder?: string | null }) {
  const api = useApi();
  const [open, setOpen] = useState(true);
  const [status, setStatus] = useState<ContextStatus | null>(null);
  const [file, setFile] = useState<ContextFileName>('PROJECT.md');
  const [text, setText] = useState('');
  const [base, setBase] = useState<string | null>(null);
  const [proposals, setProposals] = useState<ContextProposal[]>([]);
  const [history, setHistory] = useState<Entry[]>([]);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [proj, setProj] = useState<ProjectionPlan | null>(null);
  const [outside, setOutside] = useState<{ changed: number; since: number | null; truncated: boolean }>({ changed: 0, since: null, truncated: false });
  const [cli, setCli] = useState<{ id: string; label: string; billing: string } | null>(null);
  const [hook, setHook] = useState<{ settingsPath: string; installed: boolean; after: string | null; beforeSha: string | null; conflict: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const s = await api.context.status();
    if (!s.ok) {
      setStatus(null);
      setError(s.message);
      return;
    }
    setError(null);
    setStatus(s.data);
    if (s.data.mode === 'none' || s.data.mode === 'invalid') return;
    const [r, p, h, pv] = await Promise.all([api.context.read({ file }), api.context.proposals(), api.context.history({ file }), api.context.preview({ providerKind: 'claude-code' })]);
    const pj = await api.context.projectionPlan();
    if (pj.ok) setProj(pj.data);
    const hk = await api.context.hooksStatus();
    if (hk.ok) setHook(hk.data);
    const ou = await api.context.outside();
    if (ou.ok) setOutside(ou.data);
    const pl = await api.providers.list();
    if (pl.ok) {
      const c = pl.data.find((x) => x.enabled && (x.kind === 'claude-code' || x.kind === 'agent-cli'));
      setCli(c ? { id: c.id, label: c.label, billing: c.billing } : null);
    }
    if (r.ok) {
      setText(r.data.content);
      setBase(r.data.sha256);
    }
    if (p.ok) setProposals(p.data.proposals.filter((x) => x.state === 'pending'));
    if (h.ok) setHistory(h.data.entries);
    if (pv.ok) setPreview(pv.data);
  }, [api, file]);

  useEffect(() => {
    void refresh();
  }, [refresh, folder]);

  const act = async (fn: () => Promise<{ ok: true } | { ok: false; message: string }>, done?: string) => {
    setBusy(true);
    setError(null);
    const r = await fn();
    setBusy(false);
    if (!r.ok) setError(r.message);
    else if (done) toast(done);
    await refresh();
  };

  const mode = status?.mode ?? 'none';
  return (
    <section className="proof-panel ctx-panel" aria-label="Project memory">
      <div className="proof-head">
        <button type="button" className="fold-btn" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          <Icon name={open ? 'chevronDown' : 'chevronRight'} />
          <strong>Project memory</strong>
          {status && status.pending > 0 ? <span className="state-chip">{status.pending} to review</span> : null}
        </button>
      </div>
      {open ? (
        <>
          {error ? <p className="small proof-error" role="alert">{error}</p> : null}
          {mode === 'none' ? (
            <>
              <p className="small muted">{status?.message ?? 'Keep what this project is, what was decided and where it stands, in three short files under .orbyte/context/. Nothing is used until you approve it.'}</p>
              <div className="ctx-row">
                <Button variant="primary" label="Set up" isDisabled={busy} onClick={() => void act(() => api.context.init({}), 'Review the starter files below')} />
                <Button variant="secondary" label="Set up from AGENTS.md / CLAUDE.md" isDisabled={busy} tooltip="Reads (never writes) those files for a starting draft." onClick={() => void act(() => api.context.init({ seedFromExisting: true }), 'Review the starter files below')} />
              </div>
            </>
          ) : mode === 'invalid' ? (
            <p className="small proof-error">{status?.message ?? 'The memory manifest is unreadable.'}</p>
          ) : (
            <>
              {mode === 'disabled' ? <p className="small muted">Project memory is off. Runs get no memory.</p> : null}
              {status?.sourceDrift?.length ? (
                <p className="small proof-error" role="status">
                  {status.sourceDrift.join(', ')} changed since memory was imported from it.{' '}
                  <Button variant="ghost" label="Review changes" isDisabled={busy} tooltip="Proposes an updated import. Nothing changes until you approve it." onClick={() => void act(() => api.context.init({ refreshFromExisting: true }), 'Review the proposed update below')} />
                </p>
              ) : null}
              {status?.files.some((f) => f.state === 'changed-outside') ? (
                <p className="small proof-error" role="status">A file changed outside Orbyte. Runs still use the last approved text until you review it.{status?.files.some((f) => f.name === 'STATE.md' && f.state === 'changed-outside') ? ' Automatic run notes in STATE.md are paused until you accept the change.' : ''}</p>
              ) : null}
              {status?.files.length ? (() => {
                const h = memoryHealth(status.files, preview);
                return (
                  <div className={`ctx-health ctx-health-${h.level}`} data-testid="ctx-health" role="group" aria-label="Memory health">
                    <p className="small">{h.note}</p>
                    <ul className="ctx-health-bars">
                      {h.rows.map((x) => (
                        <li key={x.name} className="small">
                          <span>{x.name}</span>
                          <meter min={0} max={x.budget} low={x.budget * 0.8} high={x.budget * 0.95} optimum={0} value={Math.min(x.chars, x.budget)} aria-label={`${x.name}: ${x.chars} of ${x.budget} characters`} />
                          <span className="muted">{x.chars.toLocaleString()} / {x.budget.toLocaleString()}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                );
              })() : null}
              <div className="ctx-row" role="tablist" aria-label="Memory files">
                {FILES.map((f) => {
                  const fs = status?.files.find((x) => x.name === f);
                  return (
                    <button key={f} type="button" role="tab" aria-selected={f === file} className={`pill-select${f === file ? ' active' : ''}`} onClick={() => setFile(f)} title={fs ? STATE_LABEL[fs.state] : ''}>
                      {f.replace('.md', '')}
                      {fs?.overBudget ? ' ⚠' : ''}
                    </button>
                  );
                })}
              </div>
              {proposals.length ? (
                <ul className="proof-list" aria-label="Pending changes">
                  {proposals.map((p) => (
                    <li key={p.id} className="proof-item">
                      <span className="small"><strong>{p.file}</strong> · proposed by {p.source}{p.redacted ? ' · secrets removed' : ''}</span>
                      <pre className="proof-evidence" data-testid="ctx-diff">{p.diff || '(no textual change)'}</pre>
                      <div className="ctx-row">
                        <Button variant="ghost" label="Approve" isDisabled={busy} onClick={() => void act(() => api.context.decide({ proposalId: p.id, decision: 'approve' }), 'Memory updated')} />
                        <Button variant="ghost" label="Reject" isDisabled={busy} onClick={() => void act(() => api.context.decide({ proposalId: p.id, decision: 'reject' }), 'Rejected')} />
                      </div>
                    </li>
                  ))}
                </ul>
              ) : null}
              {outside.since !== null ? <p className="small" role="note" data-testid="ctx-stale">Memory last updated {new Date(outside.since).toLocaleString()}{outside.changed > 0 ? ` · ${outside.truncated ? 'at least ' : ''}${outside.changed} file(s) changed since. This may include Orbyte's own edits; update the memory if work happened elsewhere.` : ' · no files changed since.'}</p> : null}
              <textarea className="ctx-editor" aria-label={`${file} content`} value={text} spellCheck={false} onChange={(e) => setText(e.target.value)} rows={10} />
              <div className="ctx-row">
                <Button variant="ghost" label="Propose change" isDisabled={busy} tooltip="Creates a diff to review. Nothing changes until you approve it." onClick={() => void act(() => api.context.propose({ file, content: text, baseSha: base, source: 'user' }), 'Review the diff')} />
                {cli ? <Button variant="ghost" label="Draft update with model" isDisabled={busy} tooltip="Asks the model for one turn to draft STATE.md. You see the cost first; the result is a proposal." onClick={() => void act(async () => { const i = await api.context.draftInfo({ providerId: cli.id }); if (!i.ok) return i; if (!window.confirm(`${i.data.note} Continue?`)) return { ok: true as const }; const r = await api.context.draftRun({ providerId: cli.id, confirm: true }); return r.ok ? { ok: true as const } : r; }, 'Draft ready above for review')} /> : null}
                <Button variant="ghost" label="Import from other tools" isDisabled={busy} tooltip="Brings AGENTS.md, CLAUDE.md, GEMINI.md, Copilot, Cursor and Windsurf instructions into PROJECT.md as one change to review." onClick={() => void act(async () => { const r = await api.context.importOthers(); if (!r.ok) return r; toast(r.data.sources.length === 0 ? 'No other tool’s instruction files in this project' : r.data.proposal ? `Found ${r.data.sources.join(', ')}: review the change above` : `Already up to date with ${r.data.sources.join(', ')}`); return { ok: true as const }; })} />
                <Button variant="ghost" label="Check INBOX" isDisabled={busy} tooltip="Turns notes in local/INBOX.md into a proposal to review. Nothing is injected until you approve." onClick={() => void act(async () => { const r = await api.context.inboxIngest(); return r.ok ? { ok: true as const } : r; }, 'Any new notes are listed above for review')} />
                <Button variant="ghost" label={mode === 'disabled' ? 'Turn on' : 'Turn off'} isDisabled={busy} onClick={() => void act(() => (mode === 'disabled' ? api.context.init({}) : api.context.disable()))} />
                <Button variant="ghost" label="Delete memory" isDisabled={busy} tooltip="Removes .orbyte/context/ and its approval history." onClick={() => { if (window.confirm('Delete .orbyte/context/ and its history for this project? This cannot be undone.')) void act(() => api.context.delete({ confirm: true }), 'Memory deleted'); }} />
              </div>
                <details data-testid="ctx-mcp">
                  <summary>Use this memory from any agent (MCP)</summary>
                  <p className="small muted">Orbyte can serve this project&apos;s memory as an MCP server, so Claude Code, Antigravity, Cursor or any MCP client can read it even outside Orbyte. Two tools: read (approved memory only) and propose (adds a note to the inbox; you approve it here).</p>
                  <p className="small">Claude Code: run this in PowerShell, in this project folder.</p>
                  <pre className="proof-evidence">{MCP_CLAUDE}</pre>
                  <p className="small">Other clients: command <code>{MCP_EXE}</code>, argument <code>--mcp-memory</code>, started in the project folder (or add <code>--root &lt;folder&gt;</code>).</p>
                  <p className="small muted">That is the default install path; if you installed Orbyte elsewhere, use that orbyte.exe.</p>
                </details>
                <details>
                  <summary>Claude Code session notes (optional hook)</summary>
                  {hook ? (
                    <div data-testid="ctx-hook">
                      <p className="small">Adds a Stop hook to {hook.settingsPath} that appends one line to this project's local INBOX when Claude Code finishes outside Orbyte. It runs only a small script and never blocks Claude Code. Uninstall restores your file exactly.</p>
                      {hook.conflict ? <p className="small" role="alert">{hook.conflict}</p> : null}
                      {hook.after ? <pre className="proof-evidence">{hook.after}</pre> : null}
                      <div className="ctx-row">
                        {hook.installed ? (
                          <Button variant="ghost" label="Uninstall hook" isDisabled={busy} onClick={() => void act(async () => { const r = await api.context.hooksUninstall(); return r.ok ? { ok: true as const } : r; }, 'Hook removed')} />
                        ) : (
                          <Button variant="ghost" label="Install hook" isDisabled={busy || !!hook.conflict} onClick={() => { if (window.confirm(`Edit ${hook.settingsPath} to add the hook shown? You can uninstall it here later.`)) void act(async () => { const r = await api.context.hooksInstall({ beforeSha: hook.beforeSha, confirm: true }); return r.ok ? { ok: true as const } : r; }, 'Hook installed'); }} />
                        )}
                      </div>
                    </div>
                  ) : null}
                </details>
              {history.length ? (
                <details>
                  <summary className="small muted">History ({history.length})</summary>
                  <ul className="proof-list">
                    {history.map((h) => (
                      <li key={h.sha256} className="small ctx-row">
                        <span>{new Date(h.approvedAt).toLocaleString()} · {h.source}{h.current ? ' · current' : ''}</span>
                        {h.current ? null : <Button variant="ghost" label="Restore" isDisabled={busy} onClick={() => void act(() => api.context.restore({ file, sha256: h.sha256 }), 'Restore proposed: review the diff')} />}
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}
              {preview ? (
                <details>
                  <summary className="small muted">Next run sends {preview.parts.length ? `${preview.parts.reduce((n, p) => n + p.chars, 0)} characters` : 'nothing'}</summary>
                  <p className="small muted">{preview.parts.map((p) => `${p.name} (${p.chars})`).join(', ') || 'No approved memory yet.'}{preview.dropped.length ? ` · left out for space: ${preview.dropped.join(', ')}` : ''}{preview.blocked ? ` · ${preview.blocked}` : ''}</p>
                  {preview.text ? <pre className="proof-evidence">{preview.text}</pre> : null}
                </details>
              ) : null}
            </>
          )}
        </>
      ) : null}
    </section>
  );
}
