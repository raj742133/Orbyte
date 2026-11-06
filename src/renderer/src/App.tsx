import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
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

export type PanelSlots = Partial<Record<(typeof PANELS)[number]['area'], ReactNode>>;

export function App({ useStore, slots = {} }: { useStore: AppStore; slots?: PanelSlots }) {
  const settings = useStore((s) => s.settings);
  const info = useStore((s) => s.info);
  const loaded = useStore((s) => s.loaded);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const closeSettings = useCallback(() => setSettingsOpen(false), []);

  useEffect(() => applyAppearance(settings), [settings]);
  useEffect(() => {
    performance.mark('orbyte:shell-rendered');
  }, []);

  return (
    <div className="workbench">
      <header className="topbar">
        <h1 className="brand">Orbyte</h1>
        <button
          ref={triggerRef}
          type="button"
          className="button"
          aria-haspopup="dialog"
          aria-expanded={settingsOpen}
          aria-controls={SETTINGS_PANEL_ID}
          onClick={() => setSettingsOpen((o) => !o)}
        >
          <Icon name="settings" />
          Settings
        </button>
        {settingsOpen && <SettingsPanel useStore={useStore} onClose={closeSettings} triggerRef={triggerRef} />}
      </header>
      {PANELS.map((p) => {
        const Tag = p.area === 'editor' ? 'main' : 'section';
        return (
          <Tag key={p.area} className={`panel area-${p.area}`} aria-labelledby={`panel-${p.area}`}>
            <h2 id={`panel-${p.area}`}>
              <Icon name={p.icon} />
              {p.name}
            </h2>
            {slots[p.area] ? (
              <div className="panel-body panel-body-fill">{slots[p.area]}</div>
            ) : (
              <div className="panel-body">{p.hint}</div>
            )}
          </Tag>
        );
      })}
      <footer className="statusbar" aria-label="Status">
        <span role="status">
          {info?.safeMode && (
            <span className="danger" title={info.safeModeReason || undefined}>
              Safe mode: {info.safeModeReason || 'unknown cause'}
            </span>
          )}
          <span>{info?.version ? `v${info.version}` : loaded ? 'Unknown version' : 'Loading…'}</span>
        </span>
        {info?.startupMs != null && <span>Started in {info.startupMs} ms</span>}
      </footer>
    </div>
  );
}
