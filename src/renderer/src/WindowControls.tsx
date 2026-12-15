import type { AppStore } from './store';

// Thin-line glyphs like Windows' own caption buttons.
/**
 * Minimize / maximize / close for a frameless window whose OS draws no buttons (the Tauri build sets
 * AppInfo.windowControls). Sits where Electron's title-bar overlay draws them, in the space the top bar keeps free.
 */
export function WindowControls({ useStore }: { useStore: AppStore }) {
  const on = useStore((s) => s.info?.windowControls === true);
  if (!on) return null;
  const act = (action: 'minimize' | 'toggleMaximize' | 'close') => void window.orbyte.app.window({ action });
  return (
    <div className="window-controls" role="group" aria-label="Window">
      <button type="button" className="window-control" aria-label="Minimize" title="Minimize" onClick={() => act('minimize')}>
        <svg viewBox="0 0 10 10" aria-hidden="true"><path d="M0 5.5h10" stroke="currentColor" strokeWidth="1" /></svg>
      </button>
      <button type="button" className="window-control" aria-label="Maximize" title="Maximize or restore" onClick={() => act('toggleMaximize')} onDoubleClick={(e) => e.stopPropagation()}>
        <svg viewBox="0 0 10 10" aria-hidden="true"><rect x="1" y="1" width="8" height="8" fill="none" stroke="currentColor" strokeWidth="1" /></svg>
      </button>
      <button type="button" className="window-control close" aria-label="Close window" title="Close" onClick={() => act('close')}>
        <svg viewBox="0 0 10 10" aria-hidden="true"><path d="M0 0l10 10M10 0L0 10" stroke="currentColor" strokeWidth="1" /></svg>
      </button>
    </div>
  );
}
