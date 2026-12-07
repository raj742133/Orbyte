// Usage block at the bottom of the Chat layout's sidebar: Claude's 5-hour session and weekly windows as bars, and
// Antigravity's account quota (from `agy usage`) and last-run tokens. Shows only what each CLI reports; nothing is estimated.
import { useEffect, useState } from 'react';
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

const ago = (at: number, now = Date.now()) => {
  const m = Math.max(0, Math.round((now - at) / 6e4));
  return m < 1 ? 'just now' : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.floor(m / 60)}h ago` : `${Math.floor(m / 1440)}d ago`;
};

/** Antigravity tokens summed over today's runs (the CLI reports tokens per run, never limits). */
export interface DayTotals {
  day: string;
  inTokens: number;
  outTokens: number;
  runs: number;
}

function Meter({ label, w, at }: { label: string; w?: Win; at?: number }) {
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
  if (w.resetsAt !== undefined && w.resetsAt * 1000 <= Date.now()) {
    // The figure predates the reset; showing 0% would claim knowledge we don't have, so say what is known.
    return (
      <div className="meter" data-empty="">
        <div className="meter-top">
          <span>{label}</span>
          <span className="muted">reset</span>
        </div>
        <div className="meter-bar" aria-hidden="true" />
        <div className="meter-note muted">Was {Math.round(w.used * 100)}%. Updates on your next Claude run.</div>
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
      <div className="meter-note muted">
        {reset(w.resetsAt)}
        {at ? ` · as of ${ago(at)}` : ''}
      </div>
    </div>
  );
}

type AgyQuota = { available: boolean; fiveHour?: Win; sevenDay?: Win; message?: string };

/** Antigravity's real account quota from `agy usage` (the CLI's own sign-in; Orbyte reads no credentials). Refreshed every 5 minutes. */
function useQuota(which: 'agy' | 'claude'): { quota: AgyQuota | null; at: number } {
  const [state, setState] = useState<{ quota: AgyQuota | null; at: number }>({ quota: null, at: 0 });
  useEffect(() => {
    let live = true;
    const load = () => {
      void window.orbyte?.usage?.[which]?.().then((r) => {
        if (live && r.ok) setState({ quota: r.data, at: Date.now() });
      });
    };
    load();
    const t = setInterval(load, 5 * 60_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [which]);
  return state;
}

export function UsageMeters({ usage, agyDay }: { usage: Partial<Record<'claude' | 'agy', UsageEvent>>; agyDay?: DayTotals }) {
  const c = usage.claude;
  const a = usage.agy;
  const { quota, at: quotaAt } = useQuota('agy');
  const { quota: cq, at: cqAt } = useQuota('claude');
  const live = cq?.available ? cq : null; // Claude's own account figures win over the last run's event
  return (
    <section className="usage-card" aria-label="Usage">
      <h3 className="side-h">Claude usage</h3>
      <Meter label="Session (5h)" w={live ? live.fiveHour : c?.fiveHour} at={live ? cqAt : c?.at} />
      <Meter label="Weekly" w={live ? live.sevenDay : c?.sevenDay} at={live ? cqAt : c?.at} />
      {!c && !live ? <p className="muted small meter-note">{cq && !cq.available ? 'Shows after the first Claude run.' : 'Reading Claude limits…'}</p> : null}
      <h3 className="side-h">Antigravity usage</h3>
      {quota?.available ? (
        <>
          <Meter label="Session (5h)" w={quota.fiveHour} at={quotaAt} />
          <Meter label="Weekly" w={quota.sevenDay} at={quotaAt} />
        </>
      ) : null}
      {a && a.inputTokens !== undefined ? (
        <>
          <p className="small meter-tokens">
            Last run {kfmt(a.inputTokens)} in / {kfmt(a.outputTokens ?? 0)} out
          </p>
          {agyDay && agyDay.runs > 0 ? (
            <p className="small meter-tokens">
              Today {kfmt(agyDay.inTokens)} in / {kfmt(agyDay.outTokens)} out · {agyDay.runs} run{agyDay.runs === 1 ? '' : 's'}
            </p>
          ) : null}
        </>
      ) : (
        <p className="muted small meter-note">Token use shows after a run.</p>
      )}
      {quota && !quota.available ? <p className="muted small meter-note">{quota.message ?? 'Antigravity limits are not available.'}</p> : null}
    </section>
  );
}
