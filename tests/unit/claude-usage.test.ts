import { beforeEach, describe, expect, it } from 'vitest';
import { parseClaudeUsage, readClaudeQuota, resetClaudeUsageCache } from '../../src/main/providers/claude-usage';

const creds = (extra: Record<string, unknown> = {}) => JSON.stringify({ claudeAiOauth: { accessToken: 'TEST-TOKEN', expiresAt: 9e15, ...extra }, other: { secret: 'x' } });
const reply = (body: unknown, status = 200) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
const body = { five_hour: { utilization: 42, resets_at: '2026-12-07T11:00:00Z' }, seven_day: { utilization: 7.5, resets_at: '2026-12-14T06:00:00Z' } };

beforeEach(() => resetClaudeUsageCache());

describe('parseClaudeUsage', () => {
  it('maps 0..100 utilization to 0..1 with reset seconds', () => {
    expect(parseClaudeUsage(body)).toEqual({ available: true, fiveHour: { used: 0.42, resetsAt: Date.parse('2026-12-07T11:00:00Z') / 1000 }, sevenDay: { used: 0.075, resetsAt: Date.parse('2026-12-14T06:00:00Z') / 1000 } });
  });
  it('is unavailable when the reply has no windows or junk', () => {
    expect(parseClaudeUsage({}).available).toBe(false);
    expect(parseClaudeUsage('x').available).toBe(false);
    expect(parseClaudeUsage({ five_hour: { utilization: 150 } })).toEqual({ available: true, fiveHour: { used: 1 } });
  });
});

describe('readClaudeQuota', () => {
  it('sends the bearer token only to the usage endpoint and never returns it', async () => {
    let seen: { url: string; headers: Record<string, string> } | null = null;
    const f = (async (url: string, init: RequestInit) => {
      seen = { url, headers: init.headers as Record<string, string> };
      return new Response(JSON.stringify(body), { status: 200 });
    }) as unknown as typeof fetch;
    const out = await readClaudeQuota({ readCredentials: async () => creds(), fetch: f, now: () => 1 });
    expect(seen!.url).toBe('https://api.anthropic.com/api/oauth/usage');
    expect(seen!.headers['Authorization']).toBe('Bearer TEST-TOKEN');
    expect(JSON.stringify(out)).not.toContain('TEST-TOKEN');
    expect(out.available).toBe(true);
  });
  it('does not call out without a usable sign-in', async () => {
    let called = false;
    const f = (async () => ((called = true), new Response('{}'))) as unknown as typeof fetch;
    for (const read of [async () => { throw new Error('missing'); }, async () => 'not json', async () => creds({ expiresAt: 5 })]) {
      resetClaudeUsageCache();
      expect((await readClaudeQuota({ readCredentials: read, fetch: f, now: () => 1000 })).available).toBe(false);
    }
    expect(called).toBe(false);
  });
  it('caches for five minutes and serves the last good reply on a 429', async () => {
    let n = 0;
    const f = (async () => (++n === 1 ? new Response(JSON.stringify(body)) : new Response('{}', { status: 429 }))) as unknown as typeof fetch;
    const deps = (now: number) => ({ readCredentials: async () => creds(), fetch: f, now: () => now });
    const first = await readClaudeQuota(deps(0));
    expect(await readClaudeQuota(deps(60_000))).toEqual(first);
    expect(n).toBe(1);
    expect(await readClaudeQuota(deps(400_000))).toEqual(first); // refetched, got 429, kept the last good one
    expect(n).toBe(2);
    resetClaudeUsageCache();
    expect((await readClaudeQuota({ readCredentials: async () => creds(), fetch: reply({}, 429), now: () => 0 })).message).toMatch(/rate-limited/);
  });
});
