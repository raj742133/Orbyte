// Antigravity account quota. The agy CLI answers `agy usage --json` with groups of buckets (window 5h or weekly,
// remaining_fraction, reset_time). Orbyte only runs that fixed command and parses the reply: the CLI uses its own
// sign-in and Orbyte never reads it. Display only; nothing here gates a run.
import { run, which } from '../process';

export interface QuotaWindow {
  used: number;
  resetsAt?: number;
}
export interface AgyQuota {
  available: boolean;
  fiveHour?: QuotaWindow;
  sevenDay?: QuotaWindow;
  message?: string;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Pure: pick, per window, the group with the least remaining (the one that will run out first). */
export function parseAgyUsage(stdout: string): AgyQuota {
  let root: unknown;
  try {
    root = JSON.parse(stdout);
  } catch {
    return { available: false, message: 'The Antigravity CLI did not return usage in a form Orbyte understands.' };
  }
  const data = isObj(root) && isObj(root['command']) && isObj(root['command']['data']) ? root['command']['data'] : null;
  const groups = data && Array.isArray(data['groups']) ? data['groups'] : [];
  const best: { '5h'?: QuotaWindow; weekly?: QuotaWindow } = {};
  for (const g of groups) {
    const buckets = isObj(g) && Array.isArray(g['buckets']) ? g['buckets'] : [];
    for (const b of buckets) {
      if (!isObj(b)) continue;
      const w = b['window'];
      const rem = b['remaining_fraction'];
      if ((w !== '5h' && w !== 'weekly') || typeof rem !== 'number' || !Number.isFinite(rem)) continue;
      const used = Math.max(0, Math.min(1, 1 - rem));
      const t = typeof b['reset_time'] === 'string' ? Date.parse(b['reset_time']) : NaN;
      const win: QuotaWindow = { used, ...(Number.isFinite(t) ? { resetsAt: Math.floor(t / 1000) } : {}) };
      const cur = best[w];
      if (!cur || win.used > cur.used) best[w] = win;
    }
  }
  if (!best['5h'] && !best.weekly) return { available: false, message: 'The Antigravity CLI reported no usage windows.' };
  return { available: true, ...(best['5h'] ? { fiveHour: best['5h'] } : {}), ...(best.weekly ? { sevenDay: best.weekly } : {}) };
}

export async function readAgyQuota(deps: { resolve?: () => string | null; exec?: typeof run } = {}): Promise<AgyQuota> {
  const file = (deps.resolve ?? (() => which('agy')))();
  if (!file) return { available: false, message: 'The Antigravity CLI (agy) was not found on PATH.' };
  const r = await (deps.exec ?? run)(file, ['usage', '--json'], { timeoutMs: 20_000, maxBuffer: 256 * 1024 });
  if (r.timedOut || r.code !== 0) return { available: false, message: 'Antigravity usage could not be read. Is the CLI signed in?' };
  return parseAgyUsage(r.stdout);
}
