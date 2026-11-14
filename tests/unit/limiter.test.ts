import { describe, expect, it } from 'vitest';
import { createLimiter } from '../../src/main/limiter';

describe('limiter', () => {
  it('grants in FIFO order, releases once, and drops aborted waiters', async () => {
    const l = createLimiter(1);
    const r1 = await l.acquire();
    const order: number[] = [];
    const ac = new AbortController();
    const p2 = l.acquire().then((r) => (order.push(2), r));
    const p3 = l.acquire(ac.signal).catch(() => order.push(-3));
    const p4 = l.acquire().then((r) => (order.push(4), r));
    expect(l.waiting).toBe(3);
    ac.abort();
    await p3;
    expect(l.waiting).toBe(2);
    r1();
    r1(); // second release is a no-op
    const r2 = await p2;
    expect(l.running).toBe(1);
    r2();
    (await p4)();
    expect(order).toEqual([-3, 2, 4]);
    expect(l.running).toBe(0);
  });
  it('rejects an already-aborted signal without taking a slot', async () => {
    const l = createLimiter(1);
    const ac = new AbortController();
    ac.abort();
    await expect(l.acquire(ac.signal)).rejects.toThrow();
    expect(l.running).toBe(0);
  });
});
