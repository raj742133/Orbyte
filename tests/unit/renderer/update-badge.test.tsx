import { describe, expect, it } from 'vitest';
import { dueForCheck } from '../../../src/renderer/src/update-badge';

describe('dueForCheck', () => {
  const now = 1_800_000_000_000;
  it('checks when there was no check', () => expect(dueForCheck(null, now)).toBe(true));
  it('waits a day between checks', () => {
    expect(dueForCheck(String(now - 60_000), now)).toBe(false);
    expect(dueForCheck(String(now - 25 * 3600_000), now)).toBe(true);
  });
  it('checks again when the stored time is garbage or in the future', () => {
    expect(dueForCheck('x', now)).toBe(true);
    expect(dueForCheck(String(now + 3600_000), now)).toBe(true);
  });
});
