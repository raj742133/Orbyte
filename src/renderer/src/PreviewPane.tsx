// Preview view: a toolbar (dev-server state and controls), a collapsible Proof card, then the static preview of the
// open HTML/SVG file. The page is untrusted content (project rule 7), so it renders in a fully sandboxed iframe: no
// scripts, no same-origin, no forms, no navigation. The app CSP also blocks network.
import { useEffect, useRef, useState } from 'react';
import type { WorkspaceStore } from './workspace-store';
import { LivePreviewPanel } from './LivePreviewPanel';
import { LiveChromeView } from './LiveChromeView';
import { ProofPanel } from './ProofPanel';
import { MissionPanel } from './MissionPanel';
import { Icon } from './icons';

const PREVIEWABLE = /\.(html?|svg)$/i;

export function PreviewPane({ useWs }: { useWs: WorkspaceStore }) {
  const file = useWs((s) => s.file);
  const tab = useWs((s) => s.tabs.find((t) => t.path === s.file?.path) ?? null);
  const ok = !!file && !!tab && PREVIEWABLE.test(file.path);
  const doc = ok ? (file.path.toLowerCase().endsWith('.svg') ? `<!doctype html><body style="margin:0">${tab.draft}</body>` : tab.draft) : '';
  // Full screen covers the whole window (Esc leaves); hiding the controls gives the frame the full pane height.
  const [max, setMax] = useState(false);
  const [hideTools, setHideTools] = useState(false);
  const paneRef = useRef<HTMLDivElement>(null);
  // Real full screen where the window allows it (the main process grants it to the app's own UI only); the CSS
  // overlay (.is-max) stays as the fallback when it is refused. Esc leaves either way.
  const enterMax = () => {
    setMax(true);
    paneRef.current?.requestFullscreen?.().catch(() => undefined);
  };
  const exitMax = () => {
    setMax(false);
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
  };
  useEffect(() => {
    if (!max) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && exitMax();
    const onFs = () => !document.fullscreenElement && setMax(false);
    window.addEventListener('keydown', onKey);
    document.addEventListener('fullscreenchange', onFs);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('fullscreenchange', onFs);
    };
  }, [max]);
  useEffect(() => { if (!ok && max) exitMax(); }, [ok, max]);
  return (
    <div ref={paneRef} className={max ? 'preview-pane is-max' : 'preview-pane'}>
      {!hideTools && !max && (
        <div className="preview-side">
          <LivePreviewPanel />
          <LiveChromeView />
          <ProofPanel />
          <MissionPanel />
        </div>
      )}
      <div className="preview-stage">
      {ok ? (
        <>
          <div className="preview-bar">
            <p className="small muted preview-note">
              {max ? file.path : `Static preview of ${file.path}. Scripts and network are disabled.`}
            </p>
            {!max && (
              <button type="button" className="icon-btn ghost" aria-pressed={hideTools} aria-label={hideTools ? 'Show preview controls' : 'Hide preview controls'} title={hideTools ? 'Show controls' : 'Hide controls'} onClick={() => setHideTools((v) => !v)}>
                <Icon name="panelTop" />
              </button>
            )}
            <button type="button" className="icon-btn ghost" aria-label={max ? 'Exit full screen' : 'Full screen preview'} title={max ? 'Exit full screen (Esc)' : 'Full screen'} onClick={max ? exitMax : enterMax}>
              <Icon name={max ? 'minimize' : 'maximize'} />
            </button>
          </div>
          <iframe className="preview-frame" title={`Preview of ${file.path}`} sandbox="" srcDoc={doc} />
        </>
      ) : (
        <>
          {hideTools && (
            <button type="button" className="button preview-show-tools" onClick={() => setHideTools(false)}>Show controls</button>
          )}
          <p className="muted preview-empty">Open an .html or .svg file to preview it here.</p>
        </>
      )}
      </div>
    </div>
  );
}
