import { describe, expect, it } from 'vitest';
import { quotaWarning } from '../../../src/renderer/src/UsageHistory';

describe('quotaWarning', () => {
  const now = 1_800_000_000_000;
  const q = (u: number) => ({ available: true, fiveHour: { used: u, resetsAt: now / 1000 + 3600 } });
  it('is quiet below 80%', () => expect(quotaWarning(q(0.5), q(0.79), now)).toBeNull());
  it('names each agent that is nearly out', () => {
    const w = quotaWarning(q(0.85), q(0.95), now)!;
    expect(w).toContain('Claude has used 85%');
    expect(w).toContain('Antigravity has used 95%');
  });
  it('ignores unknown or reset windows', () => {
    expect(quotaWarning({ available: false }, null, now)).toBeNull();
    expect(quotaWarning({ available: true, fiveHour: { used: 0.99, resetsAt: now / 1000 - 1 } }, null, now)).toBeNull();
  });
});
