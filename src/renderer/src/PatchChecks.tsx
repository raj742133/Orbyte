// "Check before approving" and "Second opinion" for one waiting change. Checks run the project's own lint, typecheck
// and test scripts on a scratch copy with the change applied (the real folder is untouched); the second opinion opens
// a side chat where the other agent reviews the diff and edits nothing.
import { useEffect, useRef, useState } from 'react';
import type { z } from 'zod';
import type { ProofResult as ProofResultSchema } from '../../shared/schemas/proof';
import { useApi } from './project-api';

type ProofResult = z.infer<typeof ProofResultSchema>;
export const AUTO_CHECK_KEY = 'orbyte:auto-check';
const CHECKS = ['lint', 'typecheck', 'test'] as const;
const STATE_LABEL: Record<string, string> = { passed: 'passed', failed: 'failed', skipped: 'no script', unverified: 'not verified' };

export function secondOpinionPrompt(path: string): string {
  return `Review the proposed change to ${path} quoted above before I approve it. Is it correct, complete and safe? List concrete problems with line references, or say plainly that it looks right. Do not edit any files.`;
}

export function PatchChecks({ taskId, patchId, busy, onSecondOpinion }: { taskId: string; patchId: string; busy: boolean; onSecondOpinion?: () => void }) {
  const api = useApi();
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<ProofResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [auto, setAuto] = useState(() => localStorage.getItem(AUTO_CHECK_KEY) === '1');
  const started = useRef(false);
  const run = async () => {
    started.current = true;
    setRunning(true);
    setError(null);
    const r = await api.approvals.check({ taskId, patchId, checks: [...CHECKS] });
    setRunning(false);
    if (r.ok) setResult(r.data);
    else setError(r.message);
  };
  useEffect(() => {
    if (auto && !started.current) void run();
    // run once per card when auto-check is on
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auto]);
  return (
    <div className="patch-checks" role="group" aria-label="Before you approve">
      <div className="patch-checks-row">
        <button type="button" className="btn small" disabled={busy || running} onClick={() => void run()} title="Runs this project's lint, typecheck and test scripts on a scratch copy with this change applied. Your files are not touched.">
          {running ? 'Checking…' : result ? 'Check again' : 'Check before approving'}
        </button>
        {onSecondOpinion ? (
          <button type="button" className="btn small ghost" disabled={busy} onClick={onSecondOpinion} title="Opens a side chat where the other agent reviews this diff. It edits nothing.">
            Second opinion
          </button>
        ) : null}
        <label className="small muted patch-checks-auto">
          <input
            type="checkbox"
            checked={auto}
            onChange={(e) => {
              setAuto(e.target.checked);
              localStorage.setItem(AUTO_CHECK_KEY, e.target.checked ? '1' : '0');
            }}
          />
          Check every change
        </label>
      </div>
      {error ? (
        <p className="small error" role="alert">
          {error}
        </p>
      ) : null}
      {result ? (
        <div className="patch-checks-result" data-verdict={result.verdict} aria-label="Check results">
          <strong className="small">{result.verdict === 'passed' ? 'All checks passed with this change.' : result.verdict === 'failed' ? 'A check failed with this change.' : 'Checks incomplete.'}</strong>
          <ul>
            {result.checks.map((c) => (
              <li key={c.id} data-state={c.state}>
                <details>
                  <summary className="small">
                    {c.id} {STATE_LABEL[c.state] ?? c.state}
                    {c.durationMs ? ` · ${(c.durationMs / 1000).toFixed(1)} s` : ''}
                  </summary>
                  <pre className="patch-checks-out">{c.evidence}</pre>
                </details>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
