import { describe, expect, it } from 'vitest';
import { clampStrength } from '../../src/renderer/src/bg-strength';

describe('clampStrength', () => {
  it('keeps the strength in range and defaults bad input', () => {
    expect(clampStrength(1)).toBe(4);
    expect(clampStrength(99)).toBe(40);
    expect(clampStrength('20')).toBe(20);
    expect(clampStrength('x')).toBe(14);
  });
});
