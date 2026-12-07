// Claude subscription limits (5-hour and weekly) for the usage card. UNOFFICIAL: Anthropic documents no API for this, so
// this calls the endpoint community tools use, https://api.anthropic.com/api/oauth/usage, with the sign-in Claude Code
// keeps in ~/.claude/.credentials.json. The user approved exactly that on 2026-12-07 (credential read + this endpoint).
// Rules: the token stays in this module (never logged, never sent to the renderer, never stored by Orbyte); only the two
// percentages and reset times leave. The reply is cached for 5 minutes (the endpoint is rate-limited) and the last good
// reply is served on a failure. Display only: nothing here gates a run. The endpoint may change or vanish; any surprise
// degrades to "not available".
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AgyQuota as Quota, QuotaWindow } from './agy-usage';

const URL_USAGE = 'https://api.anthropic.com/api/oauth/usage';
const TTL_MS = 5 * 60_000;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function win(v: unknown): QuotaWindow | undefined {
  if (!isObj(v)) return undefined;
  const u = v['utilization'];
  if (typeof u !== 'number' || !Number.isFinite(u)) return undefined;
  const t = typeof v['resets_at'] === 'string' ? Date.parse(v['resets_at']) : NaN;
  return { used: Math.max(0, Math.min(1, u / 100)), ...(Number.isFinite(t) ? { resetsAt: Math.floor(t / 1000) } : {}) };
}

/** Pure: the endpoint reports utilization as 0..100 per window. */
export function parseClaudeUsage(body: unknown): Quota {
  const five = isObj(body) ? win(body['five_hour']) : undefined;
  const seven = isObj(body) ? win(body['seven_day']) : undefined;
  if (!five && !seven) return { available: false, message: 'Claude did not report limits for this account (some plans do not).' };
  return { available: true, ...(five ? { fiveHour: five } : {}), ...(seven ? { sevenDay: seven } : {}) };
}

export interface ClaudeUsageDeps {
  readCredentials?: () => Promise<string>;
  fetch?: typeof fetch;
  now?: () => number;
}

let cache: { at: number; quota: Quota } | null = null;
/** Test hook. */
export function resetClaudeUsageCache(): void {
  cache = null;
}

async function accessToken(read: () => Promise<string>, now: number): Promise<string | null> {
  try {
    const o = JSON.parse(await read()) as unknown;
    const c = isObj(o) && isObj(o['claudeAiOauth']) ? o['claudeAiOauth'] : null;
    const token = c?.['accessToken'];
    const exp = c?.['expiresAt'];
    if (typeof token !== 'string' || !token) return null;
    if (typeof exp === 'number' && exp <= now) return null; // expired: Claude Code refreshes it on its next run; Orbyte never does
    return token;
  } catch {
    return null;
  }
}

export async function readClaudeQuota(deps: ClaudeUsageDeps = {}): Promise<Quota> {
  const now = (deps.now ?? Date.now)();
  if (cache && now - cache.at < TTL_MS) return cache.quota;
  const stale = cache?.quota.available ? cache.quota : null;
  const token = await accessToken(deps.readCredentials ?? (() => readFile(join(homedir(), '.claude', '.credentials.json'), 'utf8')), now);
  if (!token) return stale ?? { available: false, message: 'Claude Code is not signed in here, or its sign-in has expired. Run Claude once to refresh it.' };
  try {
    const res = await (deps.fetch ?? fetch)(URL_USAGE, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
      headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20', Accept: 'application/json', 'User-Agent': 'orbyte-ide' },
    });
    if (!res.ok) {
      if (stale) return stale;
      return { available: false, message: res.status === 429 ? 'Claude limits are rate-limited right now; will retry.' : 'Claude limits are not available right now.' };
    }
    const quota = parseClaudeUsage(await res.json());
    cache = { at: now, quota };
    return quota;
  } catch {
    return stale ?? { available: false, message: 'Claude limits could not be read (offline?).' };
  }
}
