// G2: GitHub sign-in with the OAuth App Device Flow (client ID only, no client secret, no redirect server).
// The token is stored only through the secrets service (safeStorage) and never leaves main. `fetch`, `sleep` and the URL
// opener are injected so tests never touch the network.
import type { GithubState } from '../../shared/schemas/github';
import { AppError } from '../errors';
import type { Redactor } from '../redact';
import type { SecretsService } from '../secrets';

export const GITHUB_PROVIDER_ID = 'github';
export const DEVICE_VERIFY_URL = 'https://github.com/login/device';
export const SCOPES = 'repo read:user';
const CLIENT_ID = /^[A-Za-z0-9._-]{8,64}$/;
const FORM = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', 'User-Agent': 'Orbyte-IDE' };

export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface GithubAuth {
  state(): GithubState;
  signIn(): Promise<GithubState>;
  cancel(): GithubState;
  signOut(): Promise<GithubState>;
  /** Main-process only (git push credential, REST calls). Throws when signed out. Never exposed over IPC. */
  token(): Promise<string>;
}

export interface GithubAuthDeps {
  secrets: SecretsService;
  redactor: Redactor;
  /** Read on every use so a client ID saved in Settings takes effect without a restart. */
  clientId: string | undefined | (() => string | undefined);
  fetch: Fetch;
  openUrl: (url: string) => Promise<void> | void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});

export function createGithubAuth(d: GithubAuthDeps): GithubAuth {
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = d.now ?? Date.now;
  const clientId = (): string | undefined => (typeof d.clientId === 'function' ? d.clientId() : d.clientId);
  const isConfigured = (): boolean => { const c = clientId(); return !!c && CLIENT_ID.test(c); };
  let pending: { userCode: string; verificationUri: string; expiresAt: number } | null = null;
  let error: string | null = null;
  let run = 0; // bumps on cancel / new sign-in so a stale poll loop stops quietly

  const saved = () => d.secrets.list().find((s) => s.providerId === GITHUB_PROVIDER_ID);
  const loginOf = (label: string) => /^GitHub \((.+)\)$/.exec(label)?.[1] ?? null;

  const post = async (url: string, body: Record<string, string>) => {
    const res = await d.fetch(url, { method: 'POST', headers: FORM, body: new URLSearchParams(body).toString(), signal: AbortSignal.timeout(15_000) });
    return { status: res.status, ok: res.ok, data: rec(await res.json().catch(() => ({}))) };
  };

  async function poll(id: number, deviceCode: string, intervalSec: number, expiresAt: number): Promise<void> {
    let interval = Math.max(intervalSec, 1);
    try {
      while (id === run) {
        await sleep(interval * 1000);
        if (id !== run) return;
        if (now() >= expiresAt) throw new Error('The code expired. Start sign-in again.');
        const r = await post('https://github.com/login/oauth/access_token', {
          client_id: clientId()!,
          device_code: deviceCode,
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        });
        const err = str(r.data.error);
        if (err === 'authorization_pending') continue;
        if (err === 'slow_down') {
          interval = Math.max(num(r.data.interval) ?? interval + 5, interval + 1);
          continue;
        }
        if (err === 'expired_token') throw new Error('The code expired. Start sign-in again.');
        if (err === 'access_denied') throw new Error('Sign-in was denied on GitHub.');
        if (err) throw new Error(`GitHub sign-in failed (${err}).`);
        const token = str(r.data.access_token);
        if (!token) throw new Error('GitHub sign-in failed (no token returned).');
        d.redactor.register(token);
        const granted = (str(r.data.scope) ?? '').split(/[ ,]+/);
        if (!granted.includes('repo')) throw new Error('GitHub did not grant the "repo" permission, so Orbyte cannot push. Sign in again and approve it.');
        const u = await d.fetch('https://api.github.com/user', {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'Orbyte-IDE' },
          signal: AbortSignal.timeout(15_000),
        });
        const login = u.ok ? str(rec(await u.json().catch(() => ({}))).login) : undefined;
        if (!login) throw new Error('Could not read your GitHub profile with the new token.');
        if (id !== run) return;
        await d.secrets.store({ label: `GitHub (${login})`, providerId: GITHUB_PROVIDER_ID, value: token });
        pending = null;
        error = null;
        return;
      }
    } catch (e) {
      if (id !== run) return;
      pending = null;
      error = e instanceof AppError && e.code === 'PERMISSION_DENIED' ? 'Saving the token was not approved.' : e instanceof Error ? e.message : 'Sign-in failed';
    }
  }

  const state = (): GithubState => {
    const s = saved();
    if (s) return { configured: isConfigured(), phase: 'signedIn', login: loginOf(s.label), userCode: null, verificationUri: null, error: null };
    if (pending) return { configured: isConfigured(), phase: 'pending', login: null, userCode: pending.userCode, verificationUri: pending.verificationUri, error: null };
    return { configured: isConfigured(), phase: 'idle', login: null, userCode: null, verificationUri: null, error };
  };

  return {
    state,
    async signIn() {
      if (!isConfigured()) throw new AppError('VALIDATION', 'GitHub sign-in is not configured: enter your OAuth App client ID in Settings → Accounts (or set ORBYTE_GITHUB_CLIENT_ID).');
      if (saved()) return state();
      const id = ++run;
      error = null;
      pending = null;
      const r = await post('https://github.com/login/device/code', { client_id: clientId()!, scope: SCOPES });
      const userCode = str(r.data.user_code);
      const deviceCode = str(r.data.device_code);
      if (!r.ok || !userCode || !deviceCode) {
        const why = str(r.data.error_description) ?? str(r.data.error) ?? `HTTP ${r.status}`;
        throw new AppError('INTERNAL', `GitHub did not start sign-in: ${why}`);
      }
      const expiresAt = now() + (num(r.data.expires_in) ?? 900) * 1000;
      pending = { userCode, verificationUri: DEVICE_VERIFY_URL, expiresAt };
      // Only the fixed device page is ever opened; the URL GitHub returns is ignored.
      void Promise.resolve(d.openUrl(DEVICE_VERIFY_URL)).catch(() => undefined);
      void poll(id, deviceCode, num(r.data.interval) ?? 5, expiresAt);
      return state();
    },
    cancel() {
      run++;
      pending = null;
      error = null;
      return state();
    },
    async signOut() {
      run++;
      pending = null;
      error = null;
      for (const s of d.secrets.list().filter((x) => x.providerId === GITHUB_PROVIDER_ID)) await d.secrets.remove(s.id);
      return state();
    },
    async token() {
      const s = saved();
      if (!s) throw new AppError('PERMISSION_DENIED', 'Not signed in to GitHub');
      return d.secrets.reveal(s.id);
    },
  };
}
