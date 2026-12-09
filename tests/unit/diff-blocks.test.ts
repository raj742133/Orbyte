import { describe, expect, it } from 'vitest';
import { applyBlocks, countBlocks } from '../../src/shared/diff-blocks';
import { makeDiff } from '../../src/main/patch/engine';

describe('diff blocks', () => {
  const before = 'a\nb\nc\nd\ne\n';
  const after = 'a\nB\nc\nd\nE\nf\n';
  const diff = makeDiff('x.txt', before, after);
  it('counts change blocks', () => {
    expect(countBlocks(diff)).toBe(2);
  });
  it('applies only the kept blocks', () => {
    expect(applyBlocks(diff, new Set([0, 1]))).toBe(after);
    expect(applyBlocks(diff, new Set())).toBe(before);
    expect(applyBlocks(diff, new Set([0]))).toBe('a\nB\nc\nd\ne\n');
    expect(applyBlocks(diff, new Set([1]))).toBe('a\nb\nc\nd\nE\nf\n');
  });
});
