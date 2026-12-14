// Extensions view: Orbyte's built-in versions of well-known VS Code extensions, each with an on/off switch. Search
// filters by name, category and description; a filter shows all, on or off. The choices are saved in settings.
import { useMemo, useState } from 'react';
import { EXTENSION_BY_ID, EXTENSIONS, isExtensionOn, type ExtensionCategory, type ExtensionId } from '../../shared/extensions';
import { TOOL_PANELS, ToolPanel } from './ToolPanels';
import { setExt, useExtensionState } from './extensions-state';
import { Icon, type IconName } from './icons';
import { ExtIcon } from './ext-icons';

const CATEGORY_ICON: Record<ExtensionCategory, IconName> = {
  Formatting: 'sparkles',
  Editing: 'pencil',
  Web: 'globe',
  Mobile: 'cpu',
  Languages: 'code',
  Git: 'gitBranch',
  Tools: 'wrench',
  AI: 'bot',
  Viewers: 'eye',
};
const ORDER: readonly ExtensionCategory[] = ['Formatting', 'Editing', 'Web', 'Languages', 'Mobile', 'Git', 'Tools', 'AI', 'Viewers'];
type Show = 'all' | 'on' | 'off';

export function ExtensionsPanel() {
  const state = useExtensionState();
  const [query, setQuery] = useState('');
  const [show, setShow] = useState<Show>('all');
  const [busy, setBusy] = useState<string | null>(null);
  const [openTool, setOpenTool] = useState<ExtensionId | null>(null);
  const [expanded, setExpanded] = useState<ExtensionId | null>(null);
  const [toggleError, setToggleError] = useState<string | null>(null);
  const q = query.trim().toLowerCase();
  const list = useMemo(
    () =>
      EXTENSIONS.filter((e) => {
        const on = isExtensionOn(state, e.id);
        if (show === 'on' && !on) return false;
        if (show === 'off' && on) return false;
        return !q || `${e.name} ${e.category} ${e.summary} ${e.does}`.toLowerCase().includes(q);
      }),
    [state, show, q],
  );
  const tools = EXTENSIONS.filter((e) => TOOL_PANELS.includes(e.id) && isExtensionOn(state, e.id));
  const onCount = EXTENSIONS.filter((e) => isExtensionOn(state, e.id)).length;
  const toggle = async (id: (typeof EXTENSIONS)[number]['id'], on: boolean) => {
    setBusy(id);
    setToggleError(null);
    try {
      await setExt(id, on);
    } catch {
      setToggleError(`${EXTENSION_BY_ID[id].name} could not be turned ${on ? 'on' : 'off'}. Try again.`);
    }
    setBusy(null);
  };
  const openDef = openTool ? EXTENSION_BY_ID[openTool] : null;
  if (openDef && isExtensionOn(state, openDef.id))
    return (
      <div className="ext-view" data-testid="extensions-view">
        <header className="ext-tool-head">
          <button type="button" className="btn small ghost" onClick={() => setOpenTool(null)}>
            <Icon name="chevronLeft" /> Extensions
          </button>
          <ExtIcon id={openDef.id} size={28} />
          <div>
            <h2>{openDef.name}</h2>
            <p className="muted small">{openDef.summary}</p>
          </div>
        </header>
        <ToolPanel id={openDef.id} />
      </div>
    );
  return (
    <div className="ext-view" data-testid="extensions-view">
      <header className="ext-head">
        <div className="ext-intro">
          <p className="settings-hint">
            Orbyte’s own versions of popular VS Code extensions (VS Code extensions themselves can’t run here). Turn on what you use.
          </p>
          <span className="ext-count">
            {onCount} of {EXTENSIONS.length} on
          </span>
        </div>
        {toggleError ? (
          <p role="alert" className="error">
            {toggleError}
          </p>
        ) : null}
        <div className="ext-tools">
          <label className="ext-search">
            <Icon name="search" />
            <input type="search" placeholder="Search extensions" aria-label="Search extensions" value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => { if (e.key === 'Escape' && query) { e.stopPropagation(); setQuery(''); } }} />
          </label>
          <div className="ext-filter" role="radiogroup" aria-label="Show">
            {(['all', 'on', 'off'] as const).map((s) => (
              <button key={s} type="button" role="radio" aria-checked={show === s} className="ext-filter-btn" onClick={() => setShow(s)}>
                {s === 'all' ? 'All' : s === 'on' ? 'On' : 'Off'}
              </button>
            ))}
          </div>
        </div>
      </header>
      {tools.length && show !== 'off' && !q ? (
        <nav className="ext-quick" aria-label="Open a tool">
          {tools.map((e) => (
            <button key={e.id} type="button" className="ext-quick-btn" onClick={() => setOpenTool(e.id)}>
              <ExtIcon id={e.id} size={22} />
              <span>{e.name}</span>
            </button>
          ))}
        </nav>
      ) : null}
      {list.length === 0 ? <p className="muted small ext-empty">No extensions match.</p> : null}
      {ORDER.map((cat) => {
        const items = list.filter((e) => e.category === cat);
        if (!items.length) return null;
        return (
          <section key={cat} className="ext-group" aria-label={cat}>
            <h3 className="ext-group-title">
              <Icon name={CATEGORY_ICON[cat]} /> {cat}
            </h3>
            <ul className="ext-list">
              {items.map((e) => {
                const on = isExtensionOn(state, e.id);
                return (
                  <li key={e.id} className="ext-card" data-on={on} data-ext={e.id}>
                    <ExtIcon id={e.id} />
                    <div className="ext-card-text">
                      <div className="ext-card-name">
                        <strong>{e.name}</strong>
                        <span className="ext-summary">{e.summary}</span>
                      </div>
                      <p className="ext-does" data-open={expanded === e.id ? '' : undefined}>
                        {e.does}
                      </p>
                      {e.does.length > 140 ? (
                        <button type="button" className="linklike ext-more" aria-expanded={expanded === e.id} onClick={() => setExpanded(expanded === e.id ? null : e.id)}>
                          {expanded === e.id ? 'Less' : 'More'}
                        </button>
                      ) : null}
                      {e.needs || e.runsProjectCode ? (
                        <p className="ext-needs">
                          {e.needs ? <span>Needs: {e.needs}</span> : null}
                          {e.runsProjectCode ? <span className="ext-warn">Runs tools from the open project</span> : null}
                        </p>
                      ) : null}
                    </div>
                    <div className="ext-card-actions">
                    {on && TOOL_PANELS.includes(e.id) ? (
                      <button type="button" className="btn small" aria-label={`Open ${e.name}`} onClick={() => setOpenTool(e.id)}>
                        Open
                      </button>
                    ) : null}
                    <input
                      type="checkbox"
                      role="switch"
                      className="switch"
                      aria-label={e.name}
                      checked={on}
                      disabled={busy === e.id}
                      onChange={(ev) => void toggle(e.id, ev.target.checked)}
                    />
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
    </div>
  );
}
