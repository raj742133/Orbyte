// Claude pane: everything Claude Code loads for this project and for you (rules, skills, agents, slash commands), in one
// filterable list with a preview. Your own and project items can be edited here and new ones created from a template;
// plugin items are read-only. Text is untrusted: shown as plain text.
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
  const [draft, setDraft] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [nk, setNk] = useState<'agent' | 'command' | 'skill' | 'rule'>('agent');
  const [ns, setNs] = useState<'user' | 'project'>('user');
  const [nn, setNn] = useState('');
  const save = async () => {
    if (!sel || draft === null) return;
    const r = await window.orbyte.skills.writeConfig({ id: sel.id, text: draft });
    if (!r.ok) return setErr(r.message);
    setText({ id: sel.id, body: draft, truncated: false });
    setDraft(null);
    setErr('');
  };
  const create = async () => {
    const r = await window.orbyte.skills.createConfig({ kind: nk, scope: ns, name: nn.trim() });
    if (!r.ok) return setErr(r.message);
    setData(r.data);
    setErr('');
    setCreating(false);
    const want = nk === 'command' ? `/${nn.trim()}` : nk === 'rule' ? `rules/${nn.trim()}` : nn.trim();
    const made = r.data.items.find((i) => i.kind === nk && i.origin === ns && i.name === want);
    setNn('');
    if (made) setSel(made);
  };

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
        <button type="button" className="btn small" aria-expanded={creating} onClick={() => setCreating((c) => !c)}>
          <Icon name="plus" /> New
        </button>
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
      {creating ? (
        <form className="cc-new" aria-label="New Claude item" onSubmit={(e) => { e.preventDefault(); void create(); }}>
          <select aria-label="Kind" value={nk} onChange={(e) => setNk(e.target.value as typeof nk)}>
            <option value="agent">Agent</option>
            <option value="command">Command</option>
            <option value="skill">Skill</option>
            <option value="rule">Rule</option>
          </select>
          <select aria-label="For" value={ns} onChange={(e) => setNs(e.target.value as typeof ns)}>
            <option value="user">You (all projects)</option>
            <option value="project">This project</option>
          </select>
          <input aria-label="Name" placeholder="name-with-dashes" value={nn} maxLength={64} pattern="[a-z0-9][a-z0-9-]*" onChange={(e) => setNn(e.target.value.toLowerCase())} />
          <button type="submit" className="btn small primary" disabled={!/^[a-z0-9][a-z0-9-]{0,63}$/.test(nn.trim())}>Create</button>
        </form>
      ) : null}
      {err ? <p className="small proof-error" role="alert">{err}</p> : null}
      <div className="cc-body">
        <ul className="cc-list" aria-label="Items">
          {data && shown.length === 0 ? <li className="small muted cc-empty" data-testid="skills-local-empty">Nothing here yet.</li> : null}
          {shown.map((i) => (
            <li key={i.id}>
              <button type="button" className="cc-item" aria-current={sel?.id === i.id ? 'true' : undefined} onClick={() => { setSel(i); setDraft(null); }}>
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
                {sel.origin !== 'plugin' && text?.id === sel.id && !text.truncated ? (
                  draft === null ? (
                    <button type="button" className="btn small" onClick={() => setDraft(text.body)}>
                      <Icon name="pencil" /> Edit
                    </button>
                  ) : (
                    <>
                      <button type="button" className="btn small primary" onClick={() => void save()}>Save</button>
                      <button type="button" className="btn small ghost" onClick={() => setDraft(null)}>Cancel</button>
                    </>
                  )
                ) : null}
                {sel.projectPath && useWs ? (
                  <button type="button" className="btn small" onClick={() => void useWs.getState().openFile(sel.projectPath!)}>
                    <Icon name="fileCode" /> Open in editor
                  </button>
                ) : null}
              </div>
              {draft !== null ? (
                <textarea className="cc-edit" aria-label={`Edit ${sel.name}`} value={draft} spellCheck={false} maxLength={65536} onChange={(e) => setDraft(e.target.value)} />
              ) : (
              <pre className="cc-pre">{text?.id === sel.id ? text.body + (text.truncated ? '\n…' : '') : 'Loading…'}</pre>
              )}
            </>
          ) : (
            <p className="small muted cc-hint">Pick an item to read it. Yours and the project's can be edited here; plugin items are read-only.</p>
          )}
        </div>
      </div>
    </section>
  );
}
