// Usage block at the bottom of the Chat layout's sidebar: Claude's 5-hour session and weekly windows as bars, and
// Antigravity's last-run tokens. Shows only what each CLI reports: Claude Code exposes its limit windows, the Antigravity
// CLI exposes tokens only, so no percentage is made up for it.
import type { UsageEvent } from '../../shared/ipc/api';

export const kfmt = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));
export const reset = (s?: number, now = Date.now()) => {
  if (!s) return '';
  const ms = s * 1000 - now;
  if (ms <= 0) return 'resets now';
  const h = Math.floor(ms / 3.6e6);
  return h >= 24 ? `resets in ${Math.floor(h / 24)}d ${h % 24}h` : `resets in ${h}h ${Math.floor((ms % 3.6e6) / 6e4)}m`;
};

type Win = NonNullable<UsageEvent['fiveHour']>;

/** 0..100; a window whose reset time has passed counts as empty again (the figure is from before the reset). */
export const windowPercent = (w: Win, now = Date.now()): number => (w.resetsAt !== undefined && w.resetsAt * 1000 <= now ? 0 : Math.max(0, Math.min(100, Math.round(w.used * 100))));

function Meter({ label, w }: { label: string; w?: Win }) {
  if (!w) {
    return (
      <div className="meter" data-empty="">
        <div className="meter-top">
          <span>{label}</span>
          <span className="muted">—</span>
        </div>
        <div className="meter-bar" aria-hidden="true" />
      </div>
    );
  }
  const pct = windowPercent(w);
  const level = pct >= 90 ? 'high' : pct >= 70 ? 'mid' : 'low';
  return (
    <div className="meter" data-level={level}>
      <div className="meter-top">
        <span>{label}</span>
        <span>{pct}%</span>
      </div>
      <div className="meter-bar" role="progressbar" aria-label={`${label} used`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
        <span style={{ width: `${pct}%` }} />
      </div>
      <div className="meter-note muted">{reset(w.resetsAt)}</div>
    </div>
  );
}

export function UsageMeters({ usage }: { usage: Partial<Record<'claude' | 'agy', UsageEvent>> }) {
  const c = usage.claude;
  const a = usage.agy;
  return (
    <section className="usage-card" aria-label="Usage">
      <h3 className="side-h">Claude usage</h3>
      <Meter label="Session (5h)" w={c?.fiveHour} />
      <Meter label="Weekly" w={c?.sevenDay} />
      {!c ? <p className="muted small meter-note">Shows after the first Claude run.</p> : null}
      <h3 className="side-h">Antigravity usage</h3>
      {a && a.inputTokens !== undefined ? (
        <p className="small meter-tokens">
          Last run {kfmt(a.inputTokens)} in / {kfmt(a.outputTokens ?? 0)} out
        </p>
      ) : (
        <p className="muted small meter-note">Token use shows after a run.</p>
      )}
      <p className="muted small meter-note">The Antigravity CLI does not report session or weekly limits.</p>
    </section>
  );
}
