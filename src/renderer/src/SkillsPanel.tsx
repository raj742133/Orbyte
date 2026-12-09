// Skills UI (Phase 8). The renderer sends a source string, a preview token and names. Fetching, inspection, the
// confirmation and every file write happen in the main process. Everything shown about a skill is an untrusted claim.
import { Button } from '@astryxdesign/core/Button';
import { toast } from './Toast';
import { Icon } from './icons';
import { useEffect, useRef, useState } from 'react';
import { ClaudeConfig } from './ClaudeConfig';
import type { WorkspaceStore } from './workspace-store';
import type { InstalledSkill, SkillList, SkillPreview, SkillScope } from '../../shared/schemas/skills';

const KIND = { 'mcp-server': 'MCP server', 'cli-tool': 'CLI tool', 'ide-extension': 'IDE extension', template: 'Template' } as const;
type Result = { ok: true; data: SkillList } | { ok: false; message: string };

function Facts({ scripts, hosts, tools }: { scripts: string[]; hosts: string[]; tools: string[] }) {
  return (
    <>
      <span className="small muted skills-fact">Scripts found: {scripts.length ? scripts.join(', ') : 'none'}</span>
      <span className="small muted skills-fact">Network hosts found: {hosts.length ? hosts.join(', ') : 'none'}</span>
      <span className="small muted skills-fact">Tools it asks for: {tools.length ? `${tools.join(', ')} (not granted)` : 'none'}</span>
    </>
  );
}

export function SkillsPanel({ useWs }: { useWs?: WorkspaceStore } = {}) {
  const [list, setList] = useState<SkillList | null>(null);
  const [preview, setPreview] = useState<SkillPreview | null>(null);
  const [source, setSource] = useState('');
  const sourceRef = useRef<HTMLInputElement>(null);
  const [scope, setScope] = useState<SkillScope>('machine');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void window.orbyte.skills.list().then((r) => {
      if (r.ok) setList(r.data);
    });
  }, []);

  const act = async (fn: () => Promise<Result>, done?: () => void) => {
    setBusy(true);
    setError(null);
    const r = await fn();
    setBusy(false);
    if (r.ok) {
      setList(r.data);
      toast('Skills updated.');
      done?.();
    } else setError(r.message);
  };

  const inspect = async (src: string, sc: SkillScope) => {
    setBusy(true);
    setError(null);
    setPreview(null);
    const r = await window.orbyte.skills.inspect({ source: src, scope: sc });
    setBusy(false);
    if (r.ok) setPreview(r.data);
    else setError(r.message);
  };

  const checkUpdate = (s: InstalledSkill) => {
    const src = `${s.source.owner}/${s.source.repo}@${s.source.ref}${s.source.path ? `#${s.source.path}` : ''}`;
    setSource(src);
    setScope(s.scope);
    void inspect(src, s.scope);
  };

  return (
    <div className="skills-view">
      <ClaudeConfig {...(useWs ? { useWs } : {})} />

      <section className="skills-section skills-orbyte" aria-labelledby="skills-orbyte-h">
      <header className="skills-section-head">
        <div className="skills-section-title">
          <h3 id="skills-orbyte-h">
            Added in Orbyte <span className="skills-count">{list ? list.skills.length : '…'}</span>
          </h3>
          <p className="small muted">Skills you install from GitHub through Orbyte. Each stays off until you switch it on; then Orbyte hands it to the assistant when a task matches. Nothing downloaded is ever run.</p>
        </div>
      </header>
      <div className="skills-install">
      <h4 className="skills-sub">
        <Icon name="download" /> Install from GitHub
      </h4>
      <form
        className="skills-form"
        aria-label="Add a skill"
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy && source.trim()) void inspect(source.trim(), scope);
        }}
      >
        <input ref={sourceRef} className="skills-input" aria-label="GitHub source" placeholder="owner/repo, owner/repo@ref or owner/repo@ref#folder" value={source} maxLength={300} onChange={(e) => setSource(e.target.value)} />
        <select className="skills-select" aria-label="Install scope" value={scope} onChange={(e) => setScope(e.target.value as SkillScope)}>
          <option value="machine">This computer</option>
          <option value="project" disabled={!list?.projectAvailable}>This project</option>
        </select>
        <Button variant="ghost" label={busy ? 'Working…' : 'Inspect'} onClick={() => void inspect(source.trim(), scope)} isDisabled={busy || source.trim().length < 3} tooltip="Downloads one pinned commit from GitHub and inspects it. Nothing is installed yet." />
      </form>
      {error ? <p className="small proof-error" role="alert" data-testid="skills-error">{error}</p> : null}

      {preview ? (
        <div className="skills-preview skill-card" data-testid="skills-preview">
          <p className="small skills-line">
            <strong>{preview.owner}/{preview.repo}</strong> · {preview.ref} · pinned to <code>{preview.sha.slice(0, 12)}</code>
          </p>
          {preview.warnings.map((w) => (
            <p key={w} className="small proof-unverified skills-line">{w}</p>
          ))}
          <ul className="proof-list">
            {preview.candidates.map((c) => (
              <li key={c.name} className="skills-item">
                <span className="small">
                  <strong>{c.name}</strong> · {c.path || 'repository root'} · {c.fileCount} files, {c.bytes} bytes
                </span>
                {c.description ? <span className="small muted skills-fact">Says: {c.description}</span> : null}
                <Facts scripts={c.scripts} hosts={c.hosts} tools={c.requestedTools} />
                {c.installed ? (
                  <span className="small skills-fact">
                    Installed at <code>{c.installed.fromSha.slice(0, 8)}</code>: {c.installed.added.length} added, {c.installed.removed.length} removed, {c.installed.changed.length} changed
                    {c.installed.changed.length + c.installed.added.length + c.installed.removed.length ? ` (${[...c.installed.changed, ...c.installed.added, ...c.installed.removed].slice(0, 8).join(', ')})` : ''}
                  </span>
                ) : null}
                <Button variant="ghost" label={c.installed ? 'Update' : 'Install'} isDisabled={busy} onClick={() => void act(() => window.orbyte.skills.install({ token: preview.token, name: c.name }), () => setPreview(null))} tooltip="Asks you to confirm, then writes the files. The skill stays disabled." />
              </li>
            ))}
          </ul>
          {preview.others.length ? (
            <p className="small muted skills-line">Also found, not installed here: {preview.others.map((o) => `${KIND[o.kind]} (${o.path})`).join(', ')}</p>
          ) : null}
        </div>
      ) : null}
      </div>

      {list?.skills.length ? (
        <ul className="skill-cards" data-testid="skills-list">
          {list.skills.map((s) => (
            <li key={`${s.scope}/${s.name}`} className="skill-tile" data-enabled={s.enabled ? '' : undefined}>
              <div className="skill-tile-head">
                <span className="skill-avatar" aria-hidden="true">{s.name.slice(0, 1).toUpperCase()}</span>
                <span className="skill-tile-title">
                  <strong>{s.name}</strong>
                  <span className="small muted">{s.scope === 'project' ? 'This project' : 'This computer'} · {s.source.owner}/{s.source.repo}</span>
                </span>
                <button
                  type="button"
                  role="switch"
                  className="switch"
                  aria-checked={s.enabled}
                  aria-label={`${s.enabled ? 'Disable' : 'Enable'} ${s.name}`}
                  title={s.enabled ? 'Disable' : 'Enable'}
                  disabled={busy || (!s.enabled && s.state === 'modified')}
                  onClick={() => void act(() => window.orbyte.skills.setEnabled({ scope: s.scope, name: s.name, enabled: !s.enabled }))}
                />
              </div>
              {s.description ? <p className="small muted skill-desc">{s.description}</p> : null}
              <p className="small skill-status">
                <span className={s.state === 'modified' ? 'proof-failed' : s.enabled ? 'proof-passed' : 'proof-unverified'}>
                  <Icon name={s.state === 'modified' ? 'alert' : s.enabled ? 'circleCheck' : 'shield'} />{' '}
                  {s.state === 'modified' ? 'Changed on disk' : s.enabled ? 'On: used automatically when a task matches' : 'Off: pending your review'}
                </span>
                <code>{s.source.sha.slice(0, 8)}</code>
              </p>
              <details className="skill-more">
                <summary className="small">Details and actions</summary>
                <Facts scripts={s.scripts} hosts={s.hosts} tools={s.requestedTools} />
                <span className="skills-actions">
                  <Button variant="ghost" label="Check for update" isDisabled={busy} onClick={() => checkUpdate(s)} />
                  {s.previousSha ? <Button variant="ghost" label={`Roll back to ${s.previousSha.slice(0, 8)}`} isDisabled={busy} onClick={() => void act(() => window.orbyte.skills.rollback({ scope: s.scope, name: s.name }))} /> : null}
                  <Button variant="ghost" label="Uninstall" isDisabled={busy} onClick={() => void act(() => window.orbyte.skills.uninstall({ scope: s.scope, name: s.name }))} />
                </span>
              </details>
            </li>
          ))}
        </ul>
      ) : (
        <div className="skills-empty">
          <span className="notes-empty-icon" aria-hidden="true">
            <Icon name="puzzle" />
          </span>
          <p className="notes-empty-title" data-testid="skills-empty">No skills installed.</p>
          <p className="small muted">Only skills added here from GitHub are listed in this section. The Claude Code items above are loaded by Claude Code itself.</p>
          <button type="button" className="btn small" onClick={() => sourceRef.current?.focus()}>
            <Icon name="plus" /> Add a skill from GitHub
          </button>
        </div>
      )}
      </section>
    </div>
  );
}
