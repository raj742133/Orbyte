// Live Preview controls. The main process runs the project's dev script and opens the page in a separate,
// isolated window; this panel only starts/stops it and shows state and captured diagnostics.
import { Button } from '@astryxdesign/core/Button';
import { useEffect, useState } from 'react';
import type { PreviewStatus } from '../../shared/schemas/preview';

const IDLE: PreviewStatus = { state: 'idle', origin: null, message: null, warnings: [], diagnostics: [], dropped: 0 };
const LABEL = { idle: 'Not running', starting: 'Starting…', ready: 'Running', failed: 'Failed' } as const;

export function LivePreviewPanel() {
  const [status, setStatus] = useState<PreviewStatus>(IDLE);
  const [error, setError] = useState<string | null>(null);
  const live = status.state === 'starting' || status.state === 'ready';

  useEffect(() => {
    if (!live) return;
    let off = false;
    const tick = async () => {
      const r = await window.orbyte.preview.status({});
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
    const r = await window.orbyte.preview.start({});
    if (r.ok) setStatus(r.data);
    else setError(r.message);
  };
  const stop = async () => {
    const r = await window.orbyte.preview.stop({});
    if (r.ok) setStatus(r.data);
  };

  return (
    <section className="proof-panel" aria-label="Dev server">
      <div className="proof-head">
        <strong>Live preview</strong>
        {live ? (
          <Button variant="ghost" label="Stop" onClick={() => void stop()} />
        ) : (
          <Button variant="ghost" label="Start dev server" onClick={() => void start()} tooltip="Runs this project's dev script and opens the page it serves in a separate, isolated window. It executes code from the open folder." />
        )}
      </div>
      {error ? <p className="small proof-error" role="alert">{error}</p> : null}
      <p className={`small proof-verdict ${status.state === 'failed' ? 'proof-failed' : ''}`} data-testid="preview-state">
        {LABEL[status.state]}
        {status.origin ? ` · ${status.origin}` : ''}
        {status.message ? ` — ${status.message}` : ''}
      </p>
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
