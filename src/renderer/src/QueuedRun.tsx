// "Run when my limit resets": hold a run until a time, by default the moment the agent's 5-hour limit resets.
// The reset time comes from what Orbyte already reads: `agy usage` for Antigravity, and for Claude only when the usage
// meter is switched on (it uses an unofficial address, so it is never read just for this). Otherwise the user picks the
// time. The queue lives in this window: it is kept across reloads (localStorage) but Orbyte must stay open to run it.
import { useEffect, useRef, useState } from 'react';
import { Icon } from './icons';

export type Queued = { at: number; text: string };
const KEY = (k: string) => `orbyte:queued-run:${k}`;

export function loadQueued(key: string): Queued | null {
  try {
    const v = JSON.parse(localStorage.getItem(KEY(key)) ?? 'null') as Queued | null;
    return v && typeof v.at === 'number' && typeof v.text === 'string' ? v : null;
  } catch {
    return null;
  }
}
export function saveQueued(key: string, q: Queued | null): void {
  try {
    if (q) localStorage.setItem(KEY(key), JSON.stringify(q));
    else localStorage.removeItem(KEY(key));
  } catch {
    /* storage full or blocked: the queue still works until reload */
  }
}

/** When the agent's 5-hour window resets (ms), if Orbyte can know it without reading anything new. */
export async function nextReset(kind: 'claude-code' | 'agent-cli' | undefined): Promise<number | null> {
  const usage = (globalThis as { orbyte?: { usage?: Record<string, (() => Promise<{ ok: boolean; data?: { fiveHour?: { resetsAt?: number } } }>) | undefined> } }).orbyte?.usage;
  let meterOn = false;
  try {
    meterOn = localStorage.getItem('orbyte:usage-panel') === '1';
  } catch {
    /* ignore */
  }
  const which = kind === 'agent-cli' ? 'agy' : kind === 'claude-code' && meterOn ? 'claude' : null;
  if (!which || !usage?.[which]) return null;
  try {
    const r = await usage[which]!();
    const s = r.ok ? r.data?.fiveHour?.resetsAt : undefined;
    return s && s * 1000 > Date.now() ? s * 1000 + 60_000 : null; // a minute after, so the new window has opened
  } catch {
    return null;
  }
}

/** "13:31" for a time input, from ms. */
export function toTimeInput(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
/** The next moment (today, or tomorrow if it has passed) at "HH:MM". */
export function fromTimeInput(v: string, now = Date.now()): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(v);
  if (!m) return null;
  const d = new Date(now);
  d.setHours(Number(m[1]), Number(m[2]), 0, 0);
  if (d.getTime() <= now) d.setDate(d.getDate() + 1);
  return d.getTime();
}
export function whenLabel(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  const t = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return new Date(now).toDateString() === d.toDateString() ? t : `tomorrow ${t}`;
}

/**
 * Fires `run` at the queued time. Keeps the queue in storage under `key`; `onRestore` gives a restored queue's text
 * back to the caller (so the message is still visible in the box after a reload).
 */
export function useQueuedRun(key: string, run: (text: string) => void, onRestore?: (text: string) => void) {
  const [queued, setQueued] = useState<Queued | null>(() => loadQueued(key));
  const runRef = useRef(run);
  runRef.current = run;
  useEffect(() => {
    const q = loadQueued(key);
    setQueued(q);
    if (q && onRestore) onRestore(q.text);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  useEffect(() => {
    if (!queued) return;
    // Checked every 15 s rather than one long timer: a sleeping PC or a changed clock still fires once it is due.
    const tick = () => {
      if (Date.now() < queued.at) return;
      saveQueued(key, null);
      setQueued(null);
      runRef.current(queued.text);
    };
    tick();
    const t = setInterval(tick, 15_000);
    return () => clearInterval(t);
  }, [queued, key]);
  const queue = (at: number, text: string) => {
    const q = { at, text };
    saveQueued(key, q);
    setQueued(q);
  };
  const cancel = () => {
    saveQueued(key, null);
    setQueued(null);
  };
  return { queued, queue, cancel };
}

/** The clock button and its small form: "Run at [time]", prefilled with the reset time when known. */
export function QueueRunButton(props: { kind: 'claude-code' | 'agent-cli' | undefined; disabled?: boolean; what: string; onQueue: (at: number) => void }) {
  const [open, setOpen] = useState(false);
  const [time, setTime] = useState('');
  const [known, setKnown] = useState<boolean | null>(null);
  useEffect(() => {
    if (!open) return;
    let live = true;
    setKnown(null);
    void nextReset(props.kind).then((at) => {
      if (!live) return;
      setKnown(at !== null);
      if (at !== null) setTime(toTimeInput(at));
    });
    return () => {
      live = false;
    };
  }, [open, props.kind]);
  const at = fromTimeInput(time);
  return (
    <span className="queue-run">
      <button type="button" className="icon-btn" aria-label={`${props.what} later`} title={`${props.what} later, for example when your usage limit resets`} aria-expanded={open} disabled={props.disabled} onClick={() => setOpen((o) => !o)}>
        <Icon name="calendar" />
      </button>
      {open ? (
        <span className="queue-run-pop" role="group" aria-label={`${props.what} later`}>
          <label className="small">
            {props.what} at <input type="time" aria-label="Time" value={time} onChange={(e) => setTime(e.target.value)} />
          </label>
          <span className="small muted">{known === null ? 'Checking when your limit resets…' : known ? 'That is when your 5-hour limit resets.' : 'Reset time unknown: pick a time.'} Orbyte must stay open.</span>
          <button
            type="button"
            className="link-btn small"
            disabled={!at}
            onClick={() => {
              if (!at) return;
              props.onQueue(at);
              setOpen(false);
            }}
          >
            Queue it
          </button>
        </span>
      ) : null}
    </span>
  );
}

export function QueuedBanner({ queued, what, onCancel }: { queued: Queued; what: string; onCancel: () => void }) {
  return (
    <p className="queued-banner small" role="status" data-testid="queued-run">
      <Icon name="calendar" /> {what} at {whenLabel(queued.at)}. Keep Orbyte open.{' '}
      <button type="button" className="link-btn small" onClick={onCancel}>
        Cancel
      </button>
    </p>
  );
}
