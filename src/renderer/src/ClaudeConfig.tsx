// Claude pane: everything Claude Code loads for this project and for you (rules, skills, agents, slash commands), in one
// filterable list with a read-only preview. Project items open in the editor. Text is untrusted: shown as plain text.
import { useEffect, useMemo, useState } from 'react';
import type { ClaudeItem, ClaudeItemList } from '../../shared/schemas/skills';
import { Icon, type IconName } from './icons';
import type { WorkspaceStore } from './workspace-store';

const KINDS = [
  ['all', 'All'],
  ['rule', 'Rules'],
  ['skill', 'Skills'],
  ['agent', 'Agents'],
  ['command', 'Commands'],
] as const;
type Kind = (typeof KINDS)[number][0];
const ICON: Record<ClaudeItem['kind'], IconName> = { rule: 'fileText', skill: 'puzzle', agent: 'bot', command: 'terminal' };
const ORIGIN = (i: ClaudeItem) => (i.origin === 'plugin' ? (i.plugin ?? 'plugin') : i.origin === 'user' ? 'You' : 'Project');

export function ClaudeConfig({ useWs }: { useWs?: WorkspaceStore }) {
  const [data, setData] = useState<ClaudeItemList | null>(null);
  const [kind, setKind] = useState<Kind>('all');
  const [q, setQ] = useState('');
  const [sel, setSel] = useState<ClaudeItem | null>(null);
  const [text, setText] = useState<{ id: string; body: string; truncated: boolean } | null>(null);
  const [err, setErr] = useState('');

  const load = () =>
    void window.orbyte.skills.config().then((r) => {
      if (r.ok) setData(r.data);
      else setErr(r.message);
    });
  useEffect(load, []);
  useEffect(() => {
    if (!sel) return;
    let live = true;
    void window.orbyte.skills.readConfig({ id: sel.id }).then((r) => {
      if (!live) return;
      if (r.ok) setText({ id: sel.id, body: r.data.text, truncated: r.data.truncated });
      else setErr(r.message);
    });
    return () => {
      live = false;
    };
  }, [sel]);

  const counts = useMemo(() => {
    const m: Record<string, number> = { all: data?.items.length ?? 0 };
    for (const i of data?.items ?? []) m[i.kind] = (m[i.kind] ?? 0) + 1;
    return m;
  }, [data]);
  const shown = (data?.items ?? []).filter((i) => (kind === 'all' || i.kind === kind) && (!q.trim() || `${i.name} ${i.description} ${i.plugin ?? ''}`.toLowerCase().includes(q.trim().toLowerCase())));

  return (
    <section className="claude-config" aria-label="Claude pane" data-testid="skills-local">
      <header className="cc-head">
        <h3>Claude</h3>
        <span className="small muted">{data ? `${data.items.length}${data.truncated ? '+' : ''} items Claude Code loads` : 'Looking…'}</span>
        <button type="button" className="icon-btn" aria-label="Refresh" title="Refresh" onClick={load}>
          <Icon name="refresh" />
        </button>
      </header>
      <div className="cc-tools">
        <div className="cc-kinds" role="tablist" aria-label="Kind">
          {KINDS.map(([k, label]) => (
            <button key={k} type="button" role="tab" aria-selected={kind === k} className="cc-kind" onClick={() => setKind(k)}>
              {label} <span className="cc-count">{counts[k] ?? 0}</span>
            </button>
          ))}
        </div>
        <input className="skills-input cc-filter" type="search" aria-label="Filter" placeholder="Filter" value={q} maxLength={80} onChange={(e) => setQ(e.target.value)} />
      </div>
      {err ? <p className="small proof-error" role="alert">{err}</p> : null}
      <div className="cc-body">
        <ul className="cc-list" aria-label="Items">
          {data && shown.length === 0 ? <li className="small muted cc-empty" data-testid="skills-local-empty">Nothing here yet.</li> : null}
          {shown.map((i) => (
            <li key={i.id}>
              <button type="button" className="cc-item" aria-current={sel?.id === i.id ? 'true' : undefined} onClick={() => setSel(i)}>
                <span className="cc-icon" data-kind={i.kind} aria-hidden="true">
                  <Icon name={ICON[i.kind]} />
                </span>
                <span className="cc-text">
                  <strong>{i.name}</strong>
                  {i.description ? <span className="small muted">{i.description}</span> : null}
                </span>
                <span className="skills-origin small" data-origin={i.origin}>{ORIGIN(i)}</span>
              </button>
            </li>
          ))}
        </ul>
        <div className="cc-preview" aria-label="Preview">
          {sel ? (
            <>
              <div className="cc-preview-head">
                <strong>{sel.name}</strong>
                <span className="small muted">{ORIGIN(sel)} · {sel.kind}</span>
                {sel.projectPath && useWs ? (
                  <button type="button" className="btn small" onClick={() => void useWs.getState().openFile(sel.projectPath!)}>
                    <Icon name="fileCode" /> Open in editor
                  </button>
                ) : null}
              </div>
              <pre className="cc-pre">{text?.id === sel.id ? text.body + (text.truncated ? '\n…' : '') : 'Loading…'}</pre>
            </>
          ) : (
            <p className="small muted cc-hint">Pick an item to read it. Project items open in the editor; yours and plugins' are read-only here.</p>
          )}
        </div>
      </div>
    </section>
  );
}
