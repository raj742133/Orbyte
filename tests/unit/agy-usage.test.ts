import { describe, expect, it } from 'vitest';
import { parseAgyUsage, readAgyQuota } from '../../src/main/providers/agy-usage';

const sample = (groups: unknown) => JSON.stringify({ command: { name: 'usage', data: { groups } } });
const bucket = (window: string, remaining: number, reset: string) => ({ window, remaining_fraction: remaining, reset_time: reset });

describe('parseAgyUsage', () => {
  it('turns remaining fractions into used windows with reset seconds', () => {
    const out = parseAgyUsage(sample([{ name: 'Gemini', buckets: [bucket('weekly', 1, '2026-12-14T06:33:43Z'), bucket('5h', 0.75, '2026-12-07T11:33:43Z')] }]));
    expect(out).toEqual({ available: true, fiveHour: { used: 0.25, resetsAt: Date.parse('2026-12-07T11:33:43Z') / 1000 }, sevenDay: { used: 0, resetsAt: Date.parse('2026-12-14T06:33:43Z') / 1000 } });
  });
  it('keeps the most-used group per window', () => {
    const out = parseAgyUsage(sample([{ buckets: [bucket('5h', 0.9, '2026-12-07T11:00:00Z')] }, { buckets: [bucket('5h', 0.2, '2026-12-07T10:00:00Z')] }]));
    expect(out.fiveHour?.used).toBeCloseTo(0.8);
  });
  it('is unavailable for junk, unknown windows and out-of-range numbers are clamped', () => {
    expect(parseAgyUsage('not json').available).toBe(false);
    expect(parseAgyUsage(sample([{ buckets: [bucket('monthly', 0.5, 'x')] }])).available).toBe(false);
    expect(parseAgyUsage(sample([{ buckets: [bucket('5h', 3, 'bad')] }]))).toEqual({ available: true, fiveHour: { used: 0 } });
  });
});

describe('readAgyQuota', () => {
  it('reports a missing CLI and a failed run without throwing', async () => {
    expect((await readAgyQuota({ resolve: () => null })).available).toBe(false);
    const exec = (async () => ({ code: 1, stdout: '', stderr: '', timedOut: false, truncated: false })) as never;
    expect((await readAgyQuota({ resolve: () => 'C:\agy.exe', exec })).available).toBe(false);
  });
  it('runs only the fixed argv', async () => {
    let seen: readonly string[] = [];
    const exec = (async (_f: string, args: readonly string[]) => {
      seen = args;
      return { code: 0, stdout: sample([{ buckets: [bucket('5h', 1, '2026-12-07T11:00:00Z')] }]), stderr: '', timedOut: false, truncated: false };
    }) as never;
    expect((await readAgyQuota({ resolve: () => 'C:\agy.exe', exec })).available).toBe(true);
    expect(seen).toEqual(['usage', '--json']);
  });
});
