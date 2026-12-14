// Proof Mode UI. The user clicks Run; the main process runs the project's own scripts and returns evidence.
// A green verdict only appears when every check actually passed; skipped and unverified are always shown.
import { Button } from '@astryxdesign/core/Button';
import { useApi } from './project-api';
import { useCallback, useEffect, useState } from 'react';
import { Icon } from './icons';
import type { ProofResult, ProofShot } from '../../shared/schemas/proof';

const CHECKS = ['lint', 'typecheck', 'test', 'build'] as const;
const LABEL = { passed: 'Passed', failed: 'Failed', skipped: 'Skipped', unverified: 'Unverified' } as const;

export function ProofPanel() {
  const api = useApi();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(true);
  const [result, setResult] = useState<ProofResult | null>(null);
  // Earlier runs, newest first, kept by the main process across restarts. A failed load just leaves the list empty.
  const [history, setHistory] = useState<ProofResult[]>([]);
  const [shown, setShown] = useState<number | null>(null);

  const loadHistory = useCallback(async () => {
    const r = await api.proof.history({ limit: 10 });
    if (r.ok) setHistory(r.data);
  }, [api]);
  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);
  // Screenshots the agent's browser testing tools saved (Playwright MCP), newest first. Images only; never run.
  const [shots, setShots] = useState<ProofShot[]>([]);
  const [big, setBig] = useState<number | null>(null);
  const loadShots = useCallback(async () => {
    if (typeof api.proof.shots !== 'function') return; // older preload or a test stub without the channel
    const r = await api.proof.shots({ limit: 12 });
    if (r.ok) setShots(r.data);
  }, [api]);
  useEffect(() => {
    void loadShots();
  }, [loadShots]);

  const run = async () => {
    setBusy(true);
    setError(null);
    const r = await api.proof.run({ checks: [...CHECKS] });
    setBusy(false);
    setOpen(true);
    if (r.ok) {
      setResult(r.data);
      setShown(null);
      void loadHistory();
    } else setError(r.message);
  };
  // A stored run the user picked, else the run just made, else the most recent stored one (marked as from an earlier session).
  const picked = shown !== null ? history[shown] ?? null : null;
  const view = picked ?? result ?? history[0] ?? null;
  const fromHistory = view !== null && view !== result;

  return (
    <section className="proof-panel" aria-label="Proof Mode">
      <div className="proof-head">
        <button type="button" className="fold-btn" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          <Icon name={open ? 'chevronDown' : 'chevronRight'} />
          <strong>Proof</strong>
          {view ? <span className={`state-chip proof-${view.verdict}`}>{view.verdict}</span> : null}
        </button>
        <Button variant="secondary" label={busy ? 'Running…' : 'Run checks'} onClick={() => void run()} isDisabled={busy} tooltip="Runs this project's own lint, typecheck, test and build scripts. They execute code from the open folder." />
      </div>
      {open ? (
        <>
      {error ? <p className="small proof-error" role="alert">{error}</p> : null}
      {view ? (
        <>
          {fromHistory ? <p className="small muted" data-testid="proof-from-history">Stored result from {new Date(view.startedAt).toLocaleString()}. Run the checks to refresh it.</p> : null}
          <p className={`small proof-verdict proof-${view.verdict}`} data-testid="proof-verdict">
            {view.verdict === 'passed' ? 'All checks passed' : view.verdict === 'failed' ? 'Some checks failed' : 'Incomplete: not every check passed'} — {view.counts.passed} passed, {view.counts.failed} failed, {view.counts.skipped} skipped, {view.counts.unverified} unverified
            {view.revision ? ` · ${view.revision.slice(0, 8)}${view.dirty ? ' + uncommitted changes' : ''}` : ' · no git revision'}
          </p>
          <ul className="proof-list">
            {view.checks.map((c) => (
              <li key={c.id} className={`proof-item proof-${c.state}`}>
                <span className="small">
                  <strong>{c.id}</strong> {LABEL[c.state]}
                  {c.exitCode !== null ? ` (exit ${c.exitCode})` : ''} · {(c.durationMs / 1000).toFixed(1)}s · <code>{c.command}</code>
                </span>
                {c.evidence ? (
                  <details>
                    <summary className="small muted">Evidence</summary>
                    <pre className="proof-evidence">{c.evidence}</pre>
                  </details>
                ) : null}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="small muted">Not run yet. Nothing is verified until you run the checks.</p>
      )}
      <div className="proof-shots" data-testid="proof-shots">
        <div className="proof-shots-head">
          <span className="small muted">Test screenshots</span>
          <button type="button" className="icon-btn" aria-label="Refresh test screenshots" title="Refresh" onClick={() => void loadShots()}>
            <Icon name="refresh" />
          </button>
        </div>
        {shots.length ? (
          <>
            <div className="proof-shot-grid">
              {shots.map((s, i) => (
                <button key={`${s.name}-${s.at}`} type="button" className="proof-shot" aria-pressed={big === i} title={`${s.name} · ${new Date(s.at).toLocaleString()}`} onClick={() => setBig(big === i ? null : i)}>
                  <img src={s.dataUrl} alt={s.name} />
                </button>
              ))}
            </div>
            {big !== null && shots[big] ? <img className="proof-shot-big" src={shots[big]!.dataUrl} alt={shots[big]!.name} /> : null}
          </>
        ) : (
          <p className="small muted">None yet. Ask the agent to test something (for example "test the login page") and its screenshots show here.</p>
        )}
      </div>
      {history.length > 1 ? (
        <div className="proof-history" role="group" aria-label="Earlier runs">
          <span className="small muted">Earlier runs</span>
          {history.map((h, i) => (
            <button key={`${h.startedAt}-${i}`} type="button" className={`state-chip proof-${h.verdict}`} aria-pressed={view === h} onClick={() => setShown(i)} title={new Date(h.startedAt).toLocaleString()}>
              {new Date(h.startedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} {h.verdict}
            </button>
          ))}
        </div>
      ) : null}
        </>
      ) : null}
    </section>
  );
}
