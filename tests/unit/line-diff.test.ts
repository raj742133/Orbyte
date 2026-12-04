import { describe, expect, it } from 'vitest';
import { allLines, changedLines, hasChanges, unifiedChanges } from '../../src/renderer/src/line-diff';

describe('changedLines', () => {
  it('marks an edited line as added, and nothing when equal', () => {
    const c = changedLines('a\nb\nc', 'a\nB\nc');
    expect(c.added).toEqual([2]);
    expect(c.removed).toHaveLength(1); // the replaced line's old text, marked at the line after it
    expect(hasChanges(changedLines('same\n', 'same\n'))).toBe(false);
  });
  it('marks inserted lines at their new positions', () => {
    expect(changedLines('a\nc', 'a\nb\nc').added).toEqual([2]);
    expect(changedLines('', 'x\ny').added).toEqual([1, 2]);
  });
  it('records where lines were deleted', () => {
    const c = changedLines('a\nb\nc', 'a\nc');
    expect(c.added).toEqual([]);
    expect(c.removed).toEqual([2]);
  });
  it('treats CRLF and LF alike', () => {
    expect(hasChanges(changedLines('a\r\nb', 'a\nb'))).toBe(false);
  });
  it('stays fast and bounded on a huge rewrite', () => {
    const a = Array.from({ length: 3000 }, (_, i) => `a${i}`).join('\n');
    const b = Array.from({ length: 3000 }, (_, i) => `b${i}`).join('\n');
    expect(changedLines(a, b).added).toHaveLength(3000);
  });
});

describe('unifiedChanges', () => {
  it('reads line numbers from hunks', () => {
    const d = ['diff --git a/x b/x', '--- a/x', '+++ b/x', '@@ -1,3 +1,4 @@', ' keep', '-old', '+new', '+extra', ' tail'].join('\n');
    expect(unifiedChanges(d)).toEqual({ added: [2, 3], removed: [2] });
  });
  it('ignores header lines and returns nothing without hunks', () => {
    expect(unifiedChanges('+++ b/x\n--- a/x')).toEqual({ added: [], removed: [] });
  });
});

describe('allLines', () => {
  it('numbers every line of a new file', () => {
    expect(allLines('a\nb\nc').added).toEqual([1, 2, 3]);
    expect(allLines('').added).toEqual([]);
  });
});
