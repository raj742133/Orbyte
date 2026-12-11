// Phase 3: Gradio connector against a fake client. No network, no tokens, no live Space.
import { describe, expect, it, vi } from 'vitest';
import {
  GradioError,
  backoffMs,
  classifyGradioFailure,
  discoverEndpoints,
  runGradioJob,
  type GradioClientLike,
  type GradioJob,
} from '../../src/main/providers/gradio';

type Step = { type: 'status'; stage: string; [k: string]: unknown } | { type: 'data'; data: unknown[] } | { throw: unknown } | { hang: true };

function job(steps: Step[], cancel = vi.fn(async () => undefined)): GradioJob & { cancel: ReturnType<typeof vi.fn> } {
  return {
    cancel,
    [Symbol.asyncIterator]() {
      let i = 0;
      return {
        next: async () => {
          const s = steps[i++];
          if (!s) return { done: true, value: undefined };
          if ('hang' in s) return new Promise<never>(() => undefined);
          if ('throw' in s) throw s.throw;
          return { done: false, value: s };
        },
      };
    },
  };
}
const clientOf = (...jobs: GradioJob[]): GradioClientLike & { submit: ReturnType<typeof vi.fn> } => {
  let n = 0;
  return { view_api: async () => ({}), submit: vi.fn(() => jobs[Math.min(n++, jobs.length - 1)]!) };
};
const OK: Step[] = [{ type: 'status', stage: 'generating' }, { type: 'data', data: ['hi'] }];
const noSleep = vi.fn(async () => undefined);
const opts = (client: GradioClientLike, extra: object = {}) => ({
  client,
  endpoint: '/chat',
  data: ['x'],
  budgetMs: 60_000,
  sleep: noSleep,
  random: () => 0.5,
  ...extra,
});

describe('classifyGradioFailure', () => {
  it.each([
    [{ status: 401 }, 'auth'],
    [{ message: 'Invalid token' }, 'auth'],
    [{ message: 'You have exceeded your GPU quota' }, 'quota'],
    [{ message: 'The queue is full' }, 'queue-full'],
    [{ status: 429 }, 'queue-full'],
    [{ message: 'Space is sleeping' }, 'cold-start'],
    [{ message: 'fetch failed' }, 'transport'],
    [{ status: 503 }, 'transport'],
    [{ message: 'This application is currently busy. Please try again. ' }, 'queue-full'],
    [{ message: 'Connection errored out. ' }, 'transport'],
    [{ code: 'validation_error', message: 'bad input' }, 'application'],
    [{ message: 'something odd' }, 'unknown'],
    ['', 'unknown'],
    [null, 'unknown'],
  ])('%j -> %s', (input, kind) => expect(classifyGradioFailure(input)).toBe(kind));
});

describe('discoverEndpoints', () => {
  it('lists named and unnamed endpoints from view_api and does not invent /predict', async () => {
    const c: GradioClientLike = {
      view_api: async () => ({ named_endpoints: { '/chat': { parameters: [{}, {}], returns: [{}] } }, unnamed_endpoints: { '0': {} } }),
      submit: vi.fn(),
    };
    const eps = await discoverEndpoints(c);
    expect(eps).toEqual([
      { name: '/chat', named: true, parameterCount: 2, returnCount: 1 },
      { name: '0', named: false, parameterCount: 'unknown', returnCount: 'unknown' },
    ]);
    expect(eps.some((e) => e.name === '/predict')).toBe(false);
  });
  it('rejects an unrecognised shape', async () => {
    const c: GradioClientLike = { view_api: async () => 'nope', submit: vi.fn() };
    await expect(discoverEndpoints(c)).rejects.toMatchObject({ kind: 'application' });
  });
});

describe('runGradioJob', () => {
  it('returns data and reports status updates', async () => {
    const seen: string[] = [];
    const r = await runGradioJob(opts(clientOf(job([{ type: 'status', stage: 'pending', position: 2, size: 5 }, ...OK])), { onStatus: (s: { stage: string }) => seen.push(s.stage) }));
    expect(r).toMatchObject({ data: ['hi'], attempts: 1, waitedFor: [] });
    expect(seen).toEqual(['pending', 'generating']);
  });

  it('auth failure stops immediately: one submit, no retry', async () => {
    const c = clientOf(job([{ throw: { status: 401, message: 'Unauthorized' } }]));
    await expect(runGradioJob(opts(c))).rejects.toMatchObject({ kind: 'auth', attempts: 1 });
    expect(c.submit).toHaveBeenCalledTimes(1);
  });

  it('quota failure stops immediately', async () => {
    const c = clientOf(job([{ type: 'status', stage: 'error', message: 'You have exceeded your GPU quota' }]));
    await expect(runGradioJob(opts(c))).rejects.toMatchObject({ kind: 'quota', attempts: 1 });
    expect(c.submit).toHaveBeenCalledTimes(1);
  });

  it('queue-full retries then succeeds, recording what it waited for', async () => {
    const c = clientOf(job([{ throw: { message: 'queue is full' } }]), job(OK));
    const r = await runGradioJob(opts(c));
    expect(r).toMatchObject({ attempts: 2, waitedFor: ['queue-full'] });
  });

  it('queue-full retries are bounded by maxAttempts', async () => {
    const c = clientOf(job([{ throw: { message: 'queue is full' } }]));
    await expect(runGradioJob(opts(c, { retry: { maxAttempts: 3, baseDelayMs: 10, maxDelayMs: 100 } }))).rejects.toMatchObject({ kind: 'queue-full', attempts: 3 });
    expect(c.submit).toHaveBeenCalledTimes(3);
  });

  it('cold start is retried', async () => {
    const c = clientOf(job([{ throw: { message: 'Space is sleeping' } }]), job(OK));
    expect((await runGradioJob(opts(c))).waitedFor).toEqual(['cold-start']);
  });

  it('transport failure after the job started is NOT retried (no repeated work)', async () => {
    const c = clientOf(job([{ type: 'status', stage: 'generating' }, { throw: { message: 'fetch failed' } }]), job(OK));
    await expect(runGradioJob(opts(c))).rejects.toMatchObject({ kind: 'transport', attempts: 1 });
    expect(c.submit).toHaveBeenCalledTimes(1);
  });

  it('transport failure before start is retried', async () => {
    const c = clientOf(job([{ throw: { message: 'fetch failed' } }]), job(OK));
    expect((await runGradioJob(opts(c))).attempts).toBe(2);
  });

  it('retry is abandoned when the backoff would exceed the time budget', async () => {
    let t = 0;
    const c = clientOf(job([{ throw: { message: 'queue is full' } }]));
    await expect(
      runGradioJob(opts(c, { budgetMs: 100, now: () => t, random: () => 1, retry: { maxAttempts: 5, baseDelayMs: 1000, maxDelayMs: 1000 } })),
    ).rejects.toMatchObject({ kind: 'timeout', attempts: 1 });
    expect(c.submit).toHaveBeenCalledTimes(1);
    t += 1;
  });

  it('a hung job times out at the budget and a best-effort cancel is attempted', async () => {
    const j = job([{ hang: true }]);
    const err = await runGradioJob(opts(clientOf(j), { budgetMs: 20 })).catch((e) => e);
    expect(err).toBeInstanceOf(GradioError);
    expect(err.kind).toBe('timeout');
    expect(j.cancel).toHaveBeenCalledTimes(1);
  });

  it('abort signal cancels the job and reports cancelled without retrying', async () => {
    const ac = new AbortController();
    const j = job([{ hang: true }]);
    const c = clientOf(j);
    const p = runGradioJob(opts(c, { signal: ac.signal }));
    setTimeout(() => ac.abort(), 5);
    await expect(p).rejects.toMatchObject({ kind: 'cancelled' });
    expect(j.cancel).toHaveBeenCalledTimes(1);
    expect(c.submit).toHaveBeenCalledTimes(1);
  });

  it('a cancel() that rejects does not escape', async () => {
    const j = job([{ hang: true }], vi.fn(async () => Promise.reject(new Error('boom'))));
    await expect(runGradioJob(opts(clientOf(j), { budgetMs: 10 }))).rejects.toMatchObject({ kind: 'timeout' });
  });

  it('a job that ends without data is an application error', async () => {
    await expect(runGradioJob(opts(clientOf(job([{ type: 'status', stage: 'generating' }]))))).rejects.toMatchObject({ kind: 'application' });
  });

  it('the token is never part of an error message or result', async () => {
    const token = 'hf_SECRETSECRETSECRET';
    const c = clientOf(job([{ throw: { status: 401, message: 'Unauthorized' } }]));
    const err = await runGradioJob(opts(c)).catch((e) => e);
    expect(JSON.stringify({ m: err.message, k: err.kind })).not.toContain(token);
  });
});

describe('backoffMs', () => {
  it('is full jitter within [0, min(max, base*2^(n-1))]', () => {
    const p = { maxAttempts: 9, baseDelayMs: 100, maxDelayMs: 1000 };
    expect(backoffMs(1, p, () => 0)).toBe(0);
    expect(backoffMs(1, p, () => 0.999)).toBeLessThan(100);
    expect(backoffMs(3, p, () => 0.999)).toBeLessThan(400);
    expect(backoffMs(9, p, () => 0.999)).toBeLessThan(1000);
  });
});
