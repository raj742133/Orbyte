import { describe, expect, it } from 'vitest';
import { kfmt, reset, windowPercent } from '../../../src/renderer/src/UsageMeters';

const NOW = 1_000_000_000_000;

describe('usage meter helpers', () => {
  it('formats token counts', () => {
    expect([kfmt(999), kfmt(1500), kfmt(2_500_000)]).toEqual(['999', '1.5k', '2.5M']);
  });
  it('words the reset time', () => {
    expect(reset(undefined, NOW)).toBe('');
    expect(reset(NOW / 1000 - 5, NOW)).toBe('resets now');
    expect(reset(NOW / 1000 + 2 * 3600 + 30 * 60, NOW)).toBe('resets in 2h 30m');
    expect(reset(NOW / 1000 + 50 * 3600, NOW)).toBe('resets in 2d 2h');
  });
  it('clamps the percentage and counts an elapsed window as empty', () => {
    expect(windowPercent({ used: 0.426, resetsAt: NOW / 1000 + 60 }, NOW)).toBe(43);
    expect(windowPercent({ used: 3 }, NOW)).toBe(100);
    expect(windowPercent({ used: -1 }, NOW)).toBe(0);
    expect(windowPercent({ used: 0.9, resetsAt: NOW / 1000 - 1 }, NOW)).toBe(0);
  });
});
