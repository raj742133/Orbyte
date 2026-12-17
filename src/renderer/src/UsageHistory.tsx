// Usage history (View > Usage History, or the link under the usage meters): runs, tokens and time per day from the
// Flight Recorder on this PC, per agent, for this project or every project, plus a warning when the Claude or
// Antigravity 5-hour window is nearly used up. It counts what was recorded here; it is not a bill.
import { useEffect, useState } from 'react';
import { useApi } from './project-api';
import { kfmt, windowPercent } from './UsageMeters';

export const OPEN_USAGE_EVENT = 'orbyte:open-usage';

type Tally = { runs: number; failed: number; inputTokens: number; outputTokens: number; durationMs: number };
type History = { days: { day: string; total: Tally }[]; total: Tally; byAgent: Record<string, Tally> };
type Win = { used: number; resetsAt?: number };
type Quota = { available: boolean; fiveHour?: Win; sevenDay?: Win };

const AGENT: Record<string, string> = { 'claude-code': 'Claude Code', 'agent-cli': 'Antigravity', other: 'Other' };
const mins = (ms: number) => (ms >= 3_600_000 ? `${(ms / 3_600_000).toFixed(1)} h` : `${Math.round(ms / 60_000)} min`);

/** The quota warning line, or null when both 5-hour windows are below 80%. Exported for tests. */
export function quotaWarning(claude: Quota | null, agy: Quota | null, now = Date.now()): string | null {
  const parts: string[] = [];
  for (const [name, q] of [['Claude', claude], ['Antigravity', agy]] as const) {
    const w = q?.available ? q.fiveHour : undefined;
    const pct = w ? windowPercent(w, now) : 0;
    if (pct >= 80) parts.push(`${name} has used ${pct}% of its 5-hour window`);
  }
  return parts.length ? `${parts.join('; ')}. A long chat or mission may stop partway until the window resets.` : null;
}

export function UsageHistory() {
  const api = useApi();
  const [open, setOpen] = useState(false);
  const [days, setDays] = useState(7);
  const [all, setAll] = useState(false);
  const [h, setH] = useState<History | null>(null);
  const [err, setErr] = useState('');
  const [warn, setWarn] = useState<string | null>(null);
  useEffect(() => {
    const on = () => setOpen(true);
    window.addEventListener(OPEN_USAGE_EVENT, on);
    return () => window.removeEventListener(OPEN_USAGE_EVENT, on);
  }, []);
  useEffect(() => {
    if (!open) return;
    let live = true;
    void api.usage.history({ days, ...(all ? { all } : {}) }).then((r) => {
      if (!live) return;
      if (r.ok) (setH(r.data), setErr(''));
      else setErr(r.message);
    });
    void Promise.all([api.usage.claude().catch(() => null), api.usage.agy().catch(() => null)]).then(([c, a]) => {
      if (live) setWarn(quotaWarning(c && c.ok ? c.data : null, a && a.ok ? a.data : null));
    });
    return () => {
      live = false;
    };
  }, [open, days, all, api]);
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [open]);
  if (!open) return null;
  const max = Math.max(1, ...(h?.days.map((d) => d.total.inputTokens + d.total.outputTokens) ?? [1]));
  return (
    <div className="finder-backdrop" onMouseDown={() => setOpen(false)}>
      <section className="usage-history" role="dialog" aria-label="Usage history" onMouseDown={(e) => e.stopPropagation()}>
        <header className="usage-history-head">
          <h2>Usage history</h2>
          <div className="usage-history-tools">
            <select className="pill-select" aria-label="Period" value={days} onChange={(e) => setDays(Number(e.target.value))}>
              <option value={7}>Last 7 days</option>
              <option value={30}>Last 30 days</option>
              <option value={90}>Last 90 days</option>
            </select>
            <select className="pill-select" aria-label="Projects" value={all ? 'all' : 'this'} onChange={(e) => setAll(e.target.value === 'all')}>
              <option value="this">This project</option>
              <option value="all">All projects</option>
            </select>
            <button type="button" className="btn small ghost" onClick={() => setOpen(false)}>Close</button>
          </div>
        </header>
        {warn ? <p className="usage-warn" role="alert">{warn}</p> : null}
        {err ? <p className="small proof-error" role="alert">{err}</p> : null}
        {h ? (
          <>
            <div className="usage-totals" aria-label="Totals">
              <div><strong>{h.total.runs}</strong><span>runs{h.total.failed ? ` · ${h.total.failed} failed` : ''}</span></div>
              <div><strong>{kfmt(h.total.inputTokens)}</strong><span>tokens in</span></div>
              <div><strong>{kfmt(h.total.outputTokens)}</strong><span>tokens out</span></div>
              <div><strong>{mins(h.total.durationMs)}</strong><span>agent time</span></div>
            </div>
            <ol className="usage-bars" aria-label="Tokens per day">
              {h.days.map((d) => {
                const t = d.total.inputTokens + d.total.outputTokens;
                return (
                  <li key={d.day} title={`${d.day}: ${d.total.runs} runs, ${kfmt(d.total.inputTokens)} in, ${kfmt(d.total.outputTokens)} out`}>
                    <span className="usage-bar" style={{ height: `${Math.round((t / max) * 100)}%` }} />
                    {days <= 30 ? <span className="usage-day">{d.day.slice(8)}</span> : null}
                  </li>
                );
              })}
            </ol>
            <table className="usage-agents">
              <thead>
                <tr><th>Agent</th><th>Runs</th><th>Tokens in</th><th>Tokens out</th><th>Time</th></tr>
              </thead>
              <tbody>
                {Object.entries(h.byAgent).length === 0 ? (
                  <tr><td colSpan={5} className="muted">No runs recorded in this period.</td></tr>
                ) : (
                  Object.entries(h.byAgent).map(([k, t]) => (
                    <tr key={k}><td>{AGENT[k] ?? k}</td><td>{t.runs}</td><td>{kfmt(t.inputTokens)}</td><td>{kfmt(t.outputTokens)}</td><td>{mins(t.durationMs)}</td></tr>
                  ))
                )}
              </tbody>
            </table>
            <p className="settings-hint">Counted from the runs recorded on this PC. Token figures are what each CLI reported; a run that reported none adds to runs and time only.</p>
          </>
        ) : null}
      </section>
    </div>
  );
}
