import { type FocusEvent, type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { SIGN_IN_EVENT } from './AssistantPane';
import { Icon } from './icons';
import { SETTINGS_PANEL_ID, SettingsPanel } from './SettingsPanel';
import type { AppStore } from './store';
import { applyAppearance } from './theme';

const PANELS = [
  { name: 'Explorer', area: 'explorer', icon: 'folder', hint: 'No folder open.' },
  { name: 'Editor', area: 'editor', icon: 'fileCode', hint: 'Open a file to start editing.' },
  { name: 'Assistant', area: 'assistant', icon: 'bot', hint: 'No provider connected.' },
  { name: 'Terminal', area: 'terminal', icon: 'terminal', hint: 'No terminal running.' },
  { name: 'Preview', area: 'preview', icon: 'preview', hint: 'Nothing to preview.' },
] as const;

type Area = (typeof PANELS)[number]['area'];
export type PanelSlots = Partial<Record<Area, ReactNode>>;
type View = 'workspace' | 'assistant' | 'preview';
const viewOf = (a: Area): View => (a === 'assistant' || a === 'preview' ? a : 'workspace');

interface Props {
  useStore: AppStore;
  slots?: PanelSlots;
  /** Centre of the title bar (workspace name). */
  title?: ReactNode;
  /** Extra status-bar items: before the version, and on the right. */
  statusStart?: ReactNode;
  statusEnd?: ReactNode;
}

export function App({ useStore, slots = {}, title, statusStart, statusEnd }: Props) {
  const settings = useStore((s) => s.settings);
  const info = useStore((s) => s.info);
  const loaded = useStore((s) => s.loaded);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [active, setActive] = useState<Area>('editor');
  const [view, setView] = useState<View>('workspace');
  const goTo = (area: Area) => {
    setView(viewOf(area));
    setActive(area);
    // Focus after the view switch has rendered the region visible.
    requestAnimationFrame(() => document.getElementById(`region-${area}`)?.focus());
  };
  const triggerRef = useRef<HTMLButtonElement>(null);
  const closeSettings = useCallback(() => setSettingsOpen(false), []);

  useEffect(() => applyAppearance(settings), [settings]);
  // The Assistant's Sign in button: show the Terminal; the Terminal panel starts `agy` itself.
  useEffect(() => {
    const h = () => goTo('terminal');
    window.addEventListener(SIGN_IN_EVENT, h);
    return () => window.removeEventListener(SIGN_IN_EVENT, h);
  });
  useEffect(() => {
    performance.mark('orbyte:shell-rendered');
  }, []);

  // The rail highlights the panel that holds focus.
  const onFocus = (e: FocusEvent<HTMLDivElement>) => {
    const area = (e.target as HTMLElement).closest<HTMLElement>('[data-area]')?.dataset['area'] as Area | undefined;
    if (area) setActive(area);
  };

  return (
    <div className="workbench" data-view={view} onFocus={onFocus}>
      <header className="topbar">
        <h1 className="brand">
          <Icon name="logo" />
          Orbyte
        </h1>
        <div className="topbar-title">{title}</div>
      </header>
      <nav className="rail" aria-label="Panels">
        {PANELS.map((p) => (
          <button
            key={p.area}
            type="button"
            className="rail-btn"
            aria-label={`Go to ${p.name}`}
            aria-current={active === p.area ? 'true' : undefined}
            title={p.name}
            onClick={() => goTo(p.area)}
          >
            <Icon name={p.icon} />
          </button>
        ))}
        <span className="rail-spacer" />
        <button
          ref={triggerRef}
          type="button"
          className="rail-btn"
          aria-label="Settings"
          title="Settings"
          aria-haspopup="dialog"
          aria-expanded={settingsOpen}
          aria-controls={SETTINGS_PANEL_ID}
          onClick={() => setSettingsOpen((o) => !o)}
        >
          <Icon name="settings" />
        </button>
        {settingsOpen && <SettingsPanel useStore={useStore} onClose={closeSettings} triggerRef={triggerRef} />}
      </nav>
      {PANELS.map((p) => {
        const Tag = p.area === 'editor' ? 'main' : 'section';
        return (
          <Tag
            key={p.area}
            id={`region-${p.area}`}
            data-area={p.area}
            tabIndex={-1}
            className={`panel area-${p.area}`}
            aria-labelledby={`panel-${p.area}`}
          >
            <h2 id={`panel-${p.area}`}>
              <Icon name={p.icon} />
              {p.name}
            </h2>
            {slots[p.area] ? (
              <div className="panel-body panel-body-fill">{slots[p.area]}</div>
            ) : (
              <div className="panel-body empty">
                <Icon name={p.icon} />
                <span>{p.hint}</span>
              </div>
            )}
          </Tag>
        );
      })}
      <footer className="statusbar" aria-label="Status">
        {statusStart}
        <span role="status">
          {info?.safeMode && (
            <span className="danger" title={info.safeModeReason || undefined}>
              Safe mode: {info.safeModeReason || 'unknown cause'}
            </span>
          )}
          <span>{info?.version ? `v${info.version}` : loaded ? 'Unknown version' : 'Loading…'}</span>
        </span>
        <span className="status-end">
          {statusEnd}
          {info?.startupMs != null && <span>Started in {info.startupMs} ms</span>}
        </span>
      </footer>
    </div>
  );
}
