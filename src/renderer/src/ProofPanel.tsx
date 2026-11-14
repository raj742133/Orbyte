// Proof Mode UI. The user clicks Run; the main process runs the project's own scripts and returns evidence.
// A green verdict only appears when every check actually passed; skipped and unverified are always shown.
import { Button } from '@astryxdesign/core/Button';
import { useApi } from './project-api';
import { useState } from 'react';
import { Icon } from './icons';
import type { ProofResult } from '../../shared/schemas/proof';

const CHECKS = ['lint', 'typecheck', 'test', 'build'] as const;
const LABEL = { passed: 'Passed', failed: 'Failed', skipped: 'Skipped', unverified: 'Unverified' } as const;

export function ProofPanel() {
  const api = useApi();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(true);
  const [result, setResult] = useState<ProofResult | null>(null);

  const run = async () => {
    setBusy(true);
    setError(null);
    const r = await api.proof.run({ checks: [...CHECKS] });
    setBusy(false);
    setOpen(true);
    if (r.ok) setResult(r.data);
    else setError(r.message);
  };

  return (
    <section className="proof-panel" aria-label="Proof Mode">
      <div className="proof-head">
        <button type="button" className="fold-btn" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          <Icon name={open ? 'chevronDown' : 'chevronRight'} />
          <strong>Proof</strong>
          {result ? <span className={`state-chip proof-${result.verdict}`}>{result.verdict}</span> : null}
        </button>
        <Button variant="ghost" label={busy ? 'Running…' : 'Run checks'} onClick={() => void run()} isDisabled={busy} tooltip="Runs this project's own lint, typecheck, test and build scripts. They execute code from the open folder." />
      </div>
      {open ? (
        <>
      {error ? <p className="small proof-error" role="alert">{error}</p> : null}
      {result ? (
        <>
          <p className={`small proof-verdict proof-${result.verdict}`} data-testid="proof-verdict">
            {result.verdict === 'passed' ? 'All checks passed' : result.verdict === 'failed' ? 'Some checks failed' : 'Incomplete: not every check passed'} — {result.counts.passed} passed, {result.counts.failed} failed, {result.counts.skipped} skipped, {result.counts.unverified} unverified
            {result.revision ? ` · ${result.revision.slice(0, 8)}${result.dirty ? ' + uncommitted changes' : ''}` : ' · no git revision'}
          </p>
          <ul className="proof-list">
            {result.checks.map((c) => (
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
        </>
      ) : null}
    </section>
  );
}
