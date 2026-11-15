// Live Preview controls. The main process runs the project's dev script and opens the page in a separate,
// isolated window; this panel only starts/stops it and shows state and captured diagnostics.
import { Button } from '@astryxdesign/core/Button';
import { useApi } from './project-api';
import { useEffect, useState } from 'react';
import type { PreviewStatus } from '../../shared/schemas/preview';
import { Icon } from './icons';

const IDLE: PreviewStatus = { state: 'idle', origin: null, message: null, warnings: [], diagnostics: [], dropped: 0 };
const LABEL = { idle: 'Not running', starting: 'Starting…', ready: 'Running', failed: 'Failed' } as const;

export function LivePreviewPanel() {
  const api = useApi();
  const [status, setStatus] = useState<PreviewStatus>(IDLE);
  const [error, setError] = useState<string | null>(null);
  const live = status.state === 'starting' || status.state === 'ready';

  useEffect(() => {
    if (!live) return;
    let off = false;
    const tick = async () => {
      const r = await api.preview.status({});
      if (!off && r.ok) setStatus(r.data);
    };
    const id = setInterval(() => void tick(), 1000);
    return () => {
      off = true;
      clearInterval(id);
    };
  }, [live]);

  const start = async () => {
    setError(null);
    const r = await api.preview.start({});
    if (r.ok) setStatus(r.data);
    else setError(r.message);
  };
  const nav = async (action: 'back' | 'forward' | 'reload') => {
    const r = await api.preview.nav({ action });
    if (r.ok) setStatus(r.data);
  };
  const device = async (d: 'desktop' | 'tablet' | 'mobile') => {
    const r = await api.preview.device({ device: d });
    if (r.ok) setStatus(r.data);
  };
  const stop = async () => {
    const r = await api.preview.stop({});
    if (r.ok) setStatus(r.data);
  };

  return (
    <section className="proof-panel preview-toolbar" aria-label="Dev server">
      <div className="proof-head">
        <span className="state-chip" data-state={status.state} data-testid="preview-state">
          {LABEL[status.state]}
        </span>
        <span className="preview-url small muted" title={status.origin ?? undefined}>
          {status.origin ?? 'No dev server running'}
          {status.message ? ` — ${status.message}` : ''}
        </span>
        {status.state === 'ready' && (
          <span className="preview-nav">
            <button type="button" className="icon-btn ghost" aria-label="Back" title="Back" disabled={!status.canGoBack} onClick={() => void nav('back')}><Icon name="chevronLeft" /></button>
            <button type="button" className="icon-btn ghost" aria-label="Forward" title="Forward" disabled={!status.canGoForward} onClick={() => void nav('forward')}><Icon name="chevronRight" /></button>
            <button type="button" className="icon-btn ghost" aria-label="Reload" title="Reload" onClick={() => void nav('reload')}><Icon name="refresh" /></button>
            <select className="preview-device" aria-label="Window size" defaultValue="desktop" onChange={(e) => void device(e.target.value as 'desktop' | 'tablet' | 'mobile')}>
              <option value="desktop">Desktop</option>
              <option value="tablet">Tablet 768×1024</option>
              <option value="mobile">Mobile 375×812</option>
            </select>
          </span>
        )}
        {live ? (
          <Button variant="ghost" label="Stop" onClick={() => void stop()} />
        ) : (
          <Button variant="ghost" label="Start dev server" onClick={() => void start()} tooltip="Runs this project's dev script and opens the page it serves in a separate, isolated window. It executes code from the open folder." />
        )}
      </div>
      {error ? <p className="small proof-error" role="alert">{error}</p> : null}
      {status.warnings.map((w) => (
        <p key={w} className="small proof-unverified" role="alert">{w}</p>
      ))}
      {status.diagnostics.length ? (
        <details>
          <summary className="small muted">
            Diagnostics ({status.diagnostics.length}
            {status.dropped ? `, ${status.dropped} older dropped` : ''})
          </summary>
          <pre className="proof-evidence">{status.diagnostics.map((d) => `[${d.kind}] ${d.text}`).join('\n')}</pre>
        </details>
      ) : null}
    </section>
  );
}
