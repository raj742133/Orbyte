import { describe, expect, it } from 'vitest';
import { fitSize, frameTimes, kindOf } from '../../../src/renderer/src/attach';

describe('attach helpers', () => {
  it('classifies files by type or extension', () => {
    expect(kindOf({ type: 'image/png', name: 'x' })).toBe('image');
    expect(kindOf({ type: '', name: 'shot.JPG' })).toBe('image');
    expect(kindOf({ type: 'video/mp4', name: 'x' })).toBe('video');
    expect(kindOf({ type: '', name: 'clip.mov' })).toBe('video');
    expect(kindOf({ type: 'image/svg+xml', name: 'x.svg' })).toBeNull();
    expect(kindOf({ type: 'application/pdf', name: 'x.pdf' })).toBeNull();
  });
  it('spreads video frames through the clip and never exceeds the limit', () => {
    expect(frameTimes(0)).toEqual([]);
    expect(frameTimes(NaN)).toEqual([]);
    expect(frameTimes(2)).toHaveLength(3);
    expect(frameTimes(2, 2)).toHaveLength(2);
    const t = frameTimes(120, 8);
    expect(t).toHaveLength(8);
    expect(t.every((x, i) => x >= 0 && x < 120 && (i === 0 || x > t[i - 1]!))).toBe(true);
    expect(frameTimes(120, 3)).toHaveLength(3);
  });
  it('scales down to the longest side, never up', () => {
    expect(fitSize(3136, 1568, 1568)).toEqual({ w: 1568, h: 784 });
    expect(fitSize(100, 50, 1568)).toEqual({ w: 100, h: 50 });
  });
});
