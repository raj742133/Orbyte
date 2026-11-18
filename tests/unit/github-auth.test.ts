// G2: device-flow sign-in with a faked fetch. No network, no real token.
import { describe, expect, it } from 'vitest';
import { createGithubAuth, DEVICE_VERIFY_URL, type Fetch } from '../../src/main/github/auth';
import { createRedactor } from '../../src/main/redact';
import type { SecretsService } from '../../src/main/secrets';

const TOKEN = 'gho_' + 'a'.repeat(36);
const CID = 'Iv1.testclientid01';

function fakeSecrets() {
  const rows: { id: string; label: string; providerId: string; createdAt: number }[] = [];
  const s = {
    status: async () => ({ available: true }),
    list: () => rows,
    store: async (r: { label: string; providerId: string; value: string }) => {
      const row = { id: crypto.randomUUID(), label: r.label, providerId: r.providerId, createdAt: 0 };
      rows.push(row);
      values.set(row.id, r.value);
      return row;
    },
    remove: async (id: string) => {
      const i = rows.findIndex((x) => x.id === id);
      if (i >= 0) rows.splice(i, 1);
      return { deleted: i >= 0 };
    },
    reveal: async (id: string) => values.get(id)!,
    registerAll: async () => 0,
  };
  const values = new Map<string, string>();
  return { s: s as SecretsService, rows, values };
}

type Reply = { status?: number; body: unknown };
function setup(tokenReplies: Reply[], opts: { clientId?: string | undefined; scope?: string } = {}) {
  const calls: { url: string; body: string }[] = [];
  const opened: string[] = [];
  const queue = [...tokenReplies];
  const f: Fetch = async (url, init) => {
    calls.push({ url, body: init.body ?? '' });
    const reply = (r: Reply) => ({ ok: (r.status ?? 200) < 400, status: r.status ?? 200, json: async () => r.body });
    if (url.endsWith('/login/device/code'))
      return reply({ body: { device_code: 'dev123', user_code: 'ABCD-1234', verification_uri: 'https://evil.example/x', interval: 1, expires_in: 900 } });
    if (url.endsWith('/login/oauth/access_token')) return reply(queue.shift() ?? { body: { error: 'authorization_pending' } });
    if (url === 'https://api.github.com/user') return reply({ body: { login: 'octo' } });
    throw new Error('unexpected ' + url);
  };
  const sec = fakeSecrets();
  let t = 0;
  const sleeps: number[] = [];
  const auth = createGithubAuth({
    secrets: sec.s,
    redactor: createRedactor(),
    clientId: 'clientId' in opts ? opts.clientId : CID,
    fetch: f,
    openUrl: (u) => void opened.push(u),
    sleep: async (ms) => {
      sleeps.push(ms);
      t += ms;
    },
    now: () => t,
  });
  return { auth, calls, opened, sec, sleeps, scope: opts.scope };
}
const done = async (auth: ReturnType<typeof setup>['auth']) => {
  for (let i = 0; i < 50 && auth.state().phase === 'pending'; i++) await new Promise((r) => setTimeout(r, 0));
};
const ok = (extra: Record<string, unknown> = {}) => ({ body: { access_token: TOKEN, scope: 'repo,read:user', token_type: 'bearer', ...extra } });

describe('github device flow', () => {
  it('is unconfigured without a client id and refuses to start', async () => {
    const { auth } = setup([], { clientId: undefined });
    expect(auth.state().configured).toBe(false);
    await expect(auth.signIn()).rejects.toThrow(/not configured/);
  });

  it('signs in: pending, slow_down, then token stored via secrets; opens only the fixed device page', async () => {
    const { auth, calls, opened, sec, sleeps } = setup([{ body: { error: 'authorization_pending' } }, { body: { error: 'slow_down', interval: 10 } }, ok()]);
    const s = await auth.signIn();
    expect(s).toMatchObject({ phase: 'pending', userCode: 'ABCD-1234', verificationUri: DEVICE_VERIFY_URL });
    expect(opened).toEqual([DEVICE_VERIFY_URL]);
    expect(calls[0]!.body).toContain('scope=repo+read%3Auser');
    await done(auth);
    expect(auth.state()).toMatchObject({ phase: 'signedIn', login: 'octo', error: null });
    expect(sec.rows).toHaveLength(1);
    expect(sec.rows[0]).toMatchObject({ label: 'GitHub (octo)', providerId: 'github' });
    expect(sleeps).toEqual([1000, 1000, 10000]); // slow_down raised the interval
    expect(await auth.token()).toBe(TOKEN);
    expect(JSON.stringify(auth.state())).not.toContain(TOKEN);
  });

  it('reports expired, denied and unknown errors without storing anything', async () => {
    for (const [err, msg] of [['expired_token', /expired/], ['access_denied', /denied/], ['incorrect_client_credentials', /incorrect_client_credentials/]] as const) {
      const { auth, sec } = setup([{ body: { error: err } }]);
      await auth.signIn();
      await done(auth);
      expect(auth.state().phase).toBe('idle');
      expect(auth.state().error).toMatch(msg);
      expect(sec.rows).toHaveLength(0);
    }
  });

  it('rejects a token without the repo scope', async () => {
    const { auth, sec } = setup([ok({ scope: 'read:user' })]);
    await auth.signIn();
    await done(auth);
    expect(auth.state().error).toMatch(/repo/);
    expect(sec.rows).toHaveLength(0);
  });

  it('cancel stops polling quietly; sign-out removes the stored token', async () => {
    const a = setup([]);
    await a.auth.signIn();
    expect(a.auth.cancel()).toMatchObject({ phase: 'idle', error: null });
    const b = setup([ok()]);
    await b.auth.signIn();
    await done(b.auth);
    expect(b.auth.state().phase).toBe('signedIn');
    expect((await b.auth.signOut()).phase).toBe('idle');
    expect(b.sec.rows).toHaveLength(0);
    await expect(b.auth.token()).rejects.toThrow(/Not signed in/);
  });

  it('a declined secret store (user said no) surfaces as an error, not a stored token', async () => {
    const b = setup([ok()]);
    b.sec.s.store = async () => {
      const { AppError } = await import('../../src/main/errors');
      throw new AppError('PERMISSION_DENIED', 'no');
    };
    await b.auth.signIn();
    await done(b.auth);
    expect(b.auth.state()).toMatchObject({ phase: 'idle', error: 'Saving the token was not approved.' });
  });
});
