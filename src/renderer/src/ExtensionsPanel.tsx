// Extensions view: Orbyte's built-in versions of well-known VS Code extensions, each with an on/off switch. Search
// filters by name, category and description; a filter shows all, on or off. The choices are saved in settings.
import { useMemo, useState } from 'react';
import { EXTENSION_BY_ID, EXTENSIONS, isExtensionOn, type ExtensionCategory, type ExtensionId } from '../../shared/extensions';
import { TOOL_PANELS, ToolPanel } from './ToolPanels';
import { setExt, useExtensionState } from './extensions-state';
import { Icon, type IconName } from './icons';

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
  const onCount = EXTENSIONS.filter((e) => isExtensionOn(state, e.id)).length;
  const toggle = async (id: (typeof EXTENSIONS)[number]['id'], on: boolean) => {
    setBusy(id);
    await setExt(id, on);
    setBusy(null);
  };
  const openDef = openTool ? EXTENSION_BY_ID[openTool] : null;
  if (openDef && isExtensionOn(state, openDef.id))
    return (
      <div className="ext-view" data-testid="extensions-view">
        <header className="ext-title">
          <button type="button" className="btn small ghost" onClick={() => setOpenTool(null)}>
            ← Extensions
          </button>
          <h2>{openDef.name}</h2>
        </header>
        <ToolPanel id={openDef.id} />
      </div>
    );
  return (
    <div className="ext-view" data-testid="extensions-view">
      <header className="ext-head">
        <div className="ext-title">
          <Icon name="plug" />
          <h2>Extensions</h2>
          <span className="ext-count">
            {onCount} of {EXTENSIONS.length} on
          </span>
        </div>
        <p className="settings-hint">
          Built-in Orbyte versions of popular VS Code extensions. Orbyte can’t run VS Code extensions themselves, so each one here is
          Orbyte’s own feature that does the same job.
        </p>
        <div className="ext-tools">
          <label className="ext-search">
            <Icon name="search" />
            <input type="search" placeholder="Search extensions" aria-label="Search extensions" value={query} onChange={(e) => setQuery(e.target.value)} />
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
                    <div className="ext-card-text">
                      <div className="ext-card-name">
                        <strong>{e.name}</strong>
                        <span className="ext-summary">{e.summary}</span>
                      </div>
                      <p className="ext-does">{e.does}</p>
                      {e.needs || e.runsProjectCode ? (
                        <p className="ext-needs">
                          {e.needs ? <span>Needs: {e.needs}</span> : null}
                          {e.runsProjectCode ? <span className="ext-warn">Runs tools from the open project</span> : null}
                        </p>
                      ) : null}
                    </div>
                    {on && TOOL_PANELS.includes(e.id) ? (
                      <button type="button" className="btn small" onClick={() => setOpenTool(e.id)}>
                        Open
                      </button>
                    ) : null}
                    <input
                      type="checkbox"
                      role="switch"
                      className="switch"
                      aria-label={`${e.name} ${on ? 'on' : 'off'}`}
                      checked={on}
                      disabled={busy === e.id}
                      onChange={(ev) => void toggle(e.id, ev.target.checked)}
                    />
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
