// Claude pane: everything Claude Code loads for this project and for you (rules, skills, agents, slash commands), in one
// filterable list with a preview. Your own and project items can be edited here and new ones created from a template;
// plugin items are read-only. Text is untrusted: shown as plain text.
import { useEffect, useMemo, useState } from 'react';
import type { ClaudeItem, ClaudeItemList, ClaudeToggles } from '../../shared/schemas/skills';
import { toast } from './Toast';
import { skillKey } from './claude-skill-key';
import { showEditor } from './show-editor';
import { Icon, type IconName } from './icons';
import type { WorkspaceStore } from './workspace-store';

const KINDS = [
  ['all', 'All'],
  ['rule', 'Rules'],
  ['skill', 'Skills'],
  ['agent', 'Agents'],
  ['command', 'Commands'],
  ['settings', 'Settings'],
] as const;
type Kind = (typeof KINDS)[number][0];
const ICON: Record<ClaudeItem['kind'], IconName> = { rule: 'fileText', skill: 'puzzle', agent: 'bot', command: 'terminal', settings: 'settings' };
type Staged = { plugins: Record<string, boolean>; skills: Record<string, 'on' | 'off'> };
const EMPTY: Staged = { plugins: {}, skills: {} };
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
  // Plugin and skill switches: read from ~/.claude/settings.json, staged here, written together on Save (one confirm).
  const [toggles, setToggles] = useState<ClaudeToggles | null>(null);
  const [staged, setStaged] = useState<Staged>(EMPTY);
  const [saving, setSaving] = useState(false);
  const loadToggles = () => void window.orbyte.skills.toggles?.().then((r) => r.ok && setToggles(r.data));
  const pluginOf = (label: string) => toggles?.plugins.find((p) => p.name === label) ?? null;
  const pluginOn = (id: string) => staged.plugins[id] ?? toggles?.plugins.find((p) => p.id === id)?.enabled ?? false;
  const skillOn = (i: ClaudeItem) => {
    const k = skillKey(i);
    return (staged.skills[k] ?? (toggles?.skillOverrides[k] === 'off' ? 'off' : 'on')) === 'on';
  };
  const stagePlugin = (id: string, on: boolean) =>
    setStaged((s) => {
      const plugins = { ...s.plugins };
      if ((toggles?.plugins.find((p) => p.id === id)?.enabled ?? false) === on) delete plugins[id];
      else plugins[id] = on;
      return { ...s, plugins };
    });
  const stageSkills = (items: ClaudeItem[], on: boolean) =>
    setStaged((s) => {
      const skills = { ...s.skills };
      for (const i of items) {
        const k = skillKey(i);
        const was = toggles?.skillOverrides[k] === 'off' ? 'off' : 'on';
        if (was === (on ? 'on' : 'off')) delete skills[k];
        else skills[k] = on ? 'on' : 'off';
      }
      return { ...s, skills };
    });
  const pending = Object.keys(staged.plugins).length + Object.keys(staged.skills).length;
  const saveToggles = async () => {
    setSaving(true);
    const r = await window.orbyte.skills.setToggles({ ...(Object.keys(staged.plugins).length ? { plugins: staged.plugins } : {}), ...(Object.keys(staged.skills).length ? { skills: staged.skills } : {}) });
    setSaving(false);
    if (!r.ok) return setErr(r.message);
    setToggles(r.data);
    if (r.data.saved) {
      setStaged(EMPTY);
      toast('Saved to ~/.claude/settings.json (backup: settings.json.orbyte-backup). New Claude Code sessions use it.');
    }
  };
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

  const copyTo = async (to: 'user' | 'project') => {
    if (!sel) return;
    const r = await window.orbyte.skills.copyConfig({ id: sel.id, to });
    if (!r.ok) return setErr(r.message);
    setData(r.data);
    setErr('');
    const made = r.data.items.find((i) => i.kind === sel.kind && i.origin === to && i.name === sel.name);
    if (made) setSel(made);
  };

  const load = () =>
    void window.orbyte.skills.config().then((r) => {
      if (r.ok) setData(r.data);
      else setErr(r.message);
    });
  useEffect(load, []);
  useEffect(loadToggles, []);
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
  // Grouped by where Claude Code loads each item from: your ~/.claude, this project's .claude, then each plugin.
  const groups = useMemo(() => {
    const m = new Map<string, { key: string; label: string; icon: IconName; hint: string; items: ClaudeItem[] }>();
    for (const i of shown) {
      const key = i.origin === 'plugin' ? `plugin:${i.plugin ?? 'plugin'}` : i.origin;
      let g = m.get(key);
      if (!g) {
        g =
          i.origin === 'user'
            ? { key, label: 'Your ~/.claude', icon: 'user', hint: 'Editable', items: [] }
            : i.origin === 'project'
              ? { key, label: 'This project', icon: 'folder', hint: 'Editable', items: [] }
              : { key, label: i.plugin ?? 'Plugin', icon: 'box', hint: 'Plugin, read-only', items: [] };
        m.set(key, g);
      }
      g.items.push(i);
    }
    const rank = (k: string) => (k === 'user' ? 0 : k === 'project' ? 1 : 2);
    return [...m.values()].sort((a, b) => rank(a.key) - rank(b.key) || a.label.localeCompare(b.label));
  }, [shown]);
  // Plugin groups start folded so your own items come first; a filter opens everything that matches.
  const [toggled, setToggled] = useState<ReadonlySet<string>>(() => new Set());
  const isOpen = (key: string) => (q.trim() ? true : key.startsWith('plugin:') ? toggled.has(key) : !toggled.has(key));
  const toggle = (key: string) => setToggled((s) => {
    const n = new Set(s);
    if (n.has(key)) n.delete(key);
    else n.add(key);
    return n;
  });

  return (
    <section className="claude-config skills-section" aria-labelledby="cc-title" data-testid="skills-local">
      <header className="skills-section-head">
        <div className="skills-section-title">
          <h3 id="cc-title">
            From Claude Code on this computer <span className="skills-count">{data ? `${data.items.length}${data.truncated ? '+' : ''}` : '…'}</span>
          </h3>
          <p className="small muted">The rules, skills, agents and commands Claude Code loads by itself: from its plugins, your own ~/.claude and this project.</p>
          <p className="small muted cc-toggle-help">
            <strong>Switches:</strong> a plugin&apos;s switch sets <code>enabledPlugins</code> (the whole plugin: its skills, agents, commands, hooks and MCP servers). A skill&apos;s switch sets <code>skillOverrides</code> to <code>off</code>, which hides it from Claude and from <code>/name</code>. Both live in ~/.claude/settings.json, apply to new Claude Code sessions everywhere, and are saved only when you press Save (with a confirm and a backup).
          </p>
          <p className="small muted cc-lean-note">
            <Icon name="info" /> Lean chat turns (Settings → Claude Code, on by default) already leave skills, plugin commands and your MCP servers out of Orbyte&apos;s chat turns. These switches matter for edit mode, Missions and Claude Code in the terminal.
          </p>
        </div>
        <span className="skills-section-actions">
          <button type="button" className="btn small" aria-expanded={creating} onClick={() => setCreating((c) => !c)}>
            <Icon name="plus" /> New
          </button>
          <button type="button" className="icon-btn ghost" aria-label="Refresh" title="Refresh" onClick={() => { load(); loadToggles(); }}>
            <Icon name="refresh" />
          </button>
        </span>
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
      {pending ? (
        <div className="cc-pending" role="status" data-testid="cc-pending">
          <span className="small">{pending} change{pending === 1 ? '' : 's'} to Claude Code&apos;s settings, not saved yet</span>
          <button type="button" className="btn small primary" disabled={saving} onClick={() => void saveToggles()}>{saving ? 'Saving…' : 'Save…'}</button>
          <button type="button" className="btn small ghost" disabled={saving} onClick={() => setStaged(EMPTY)}>Discard</button>
        </div>
      ) : null}
      <div className="cc-body">
        <div className="cc-list" aria-label="Items" role="list">
          {data && shown.length === 0 ? <p className="small muted cc-empty" data-testid="skills-local-empty">{q.trim() ? 'Nothing matches the filter.' : 'Nothing here yet.'}</p> : null}
          {groups.map((g) => {
            const open = isOpen(g.key);
            return (
              <div key={g.key} className="cc-group" role="listitem" data-off={(() => { const pl = g.key.startsWith('plugin:') ? pluginOf(g.label) : null; return g.key.startsWith('plugin:') && (!pl || !pluginOn(pl.id)) ? '' : undefined; })()}>
                <div className="cc-group-row">
                <button type="button" className="cc-group-head" aria-expanded={open} onClick={() => toggle(g.key)}>
                  <Icon name={open ? 'chevronDown' : 'chevronRight'} />
                  <Icon name={g.icon} />
                  <span className="cc-group-name" title={g.label}>{g.label}</span>
                  {(() => {
                    const hint = g.key.startsWith('plugin:') ? (pluginOf(g.label) ? (pluginOn(pluginOf(g.label)!.id) ? 'Plugin on' : 'Plugin off') : 'Not installed: Claude Code does not load it') : g.hint;
                    return <span className="cc-group-hint small muted" title={hint}>{hint}</span>;
                  })()}
                  <span className="cc-count">{g.items.length}</span>
                </button>
                {(() => {
                  const pl = g.key.startsWith('plugin:') ? pluginOf(g.label) : null;
                  const skills = g.items.filter((i) => i.kind === 'skill');
                  if (g.key.startsWith('plugin:') && !pl) return null;
                  return (
                    <span className="cc-group-actions">
                      {pl || skills.length ? (
                        <>
                          <button type="button" className="btn small ghost" title={pl ? `Turn the ${pl.name} plugin on and show all its skills` : 'Show all of these skills to Claude'} onClick={() => { if (pl) stagePlugin(pl.id, true); stageSkills(skills, true); }}>Enable all</button>
                          <button type="button" className="btn small ghost" title={pl ? `Turn the whole ${pl.name} plugin off (skills, agents, commands, hooks)` : 'Hide all of these skills from Claude and /name'} onClick={() => (pl ? stagePlugin(pl.id, false) : stageSkills(skills, false))}>Disable all</button>
                        </>
                      ) : null}
                      {pl ? (
                        <button
                          type="button"
                          role="switch"
                          className="switch"
                          aria-checked={pluginOn(pl.id)}
                          aria-label={`Plugin ${pl.name}`}
                          title={`enabledPlugins["${pl.id}"]: turns the whole plugin on or off (${g.items.length} item${g.items.length === 1 ? '' : 's'} listed here, plus its hooks and MCP servers)`}
                          onClick={() => stagePlugin(pl.id, !pluginOn(pl.id))}
                        />
                      ) : null}
                    </span>
                  );
                })()}
                </div>
                {open ? (
                  <ul className="cc-group-items" aria-label={g.label}>
                    {g.items.map((i) => (
                      <li key={i.id} className="cc-item-row" data-off={i.kind === 'skill' && toggles && !skillOn(i) ? '' : undefined}>
                        <button type="button" className="cc-item" aria-current={sel?.id === i.id ? 'true' : undefined} onClick={() => { setSel(i); setDraft(null); }}>
                          <span className="cc-icon" data-kind={i.kind} aria-hidden="true">
                            <Icon name={ICON[i.kind]} />
                          </span>
                          <span className="cc-text">
                            <strong title={i.name}>{i.name}</strong>
                            {i.description ? <span className="small muted" title={i.description}>{i.description}</span> : null}
                          </span>
                          <span className="cc-kind-tag small">{i.kind}</span>
                        </button>
                        {i.kind === 'skill' && toggles && !(i.origin === 'plugin' && !pluginOf(i.plugin ?? '')) ? (
                          <button
                            type="button"
                            role="switch"
                            className="switch cc-skill-switch"
                            aria-checked={skillOn(i)}
                            aria-label={`Skill ${skillKey(i)}`}
                            title={`skillOverrides["${skillKey(i)}"]: off hides this skill from Claude and from /${skillKey(i)}${i.origin === 'plugin' && pluginOf(i.plugin ?? '') && !pluginOn(pluginOf(i.plugin ?? '')!.id) ? ' (its plugin is off, so it is not loaded either way)' : ''}`}
                            onClick={() => stageSkills([i], !skillOn(i))}
                          />
                        ) : null}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            );
          })}
        </div>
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
                {(sel.origin === 'user' || sel.origin === 'project') && sel.kind !== 'settings' && draft === null ? (
                  <button type="button" className="btn small ghost" title={sel.origin === 'user' ? "Copy into this project's .claude" : 'Copy into your ~/.claude'} onClick={() => void copyTo(sel.origin === 'user' ? 'project' : 'user')}>
                    <Icon name="copy" /> {sel.origin === 'user' ? 'Copy to project' : 'Copy to you'}
                  </button>
                ) : null}
                {sel.projectPath && useWs ? (
                  <button type="button" className="btn small" onClick={() => void useWs.getState().openFile(sel.projectPath!).then(showEditor)}>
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
