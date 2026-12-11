import { describe, expect, it } from 'vitest';
import { parseHunks, revertHunk } from '../../src/renderer/src/hunks';

const diff = ['diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', '@@ -1,3 +1,3 @@', ' one', '-two', '+TWO', ' three', '@@ -8,2 +8,3 @@', ' eight', '+inserted', ' nine', ''].join('\n');
const now = ['one', 'TWO', 'three', 'four', 'five', 'six', 'seven', 'eight', 'inserted', 'nine', ''].join('\n');

describe('per-hunk revert', () => {
  it('splits a diff into hunks', () => {
    const { head, hunks } = parseHunks(diff);
    expect(head).toContain('+++ b/a.ts');
    expect(hunks.map((h) => h.newStart)).toEqual([1, 8]);
  });
  it('undoes only the chosen hunk', () => {
    const { hunks } = parseHunks(diff);
    expect(revertHunk(now, hunks[1]!)).toBe(now.replace('inserted\n', ''));
    expect(revertHunk(now, hunks[0]!)).toBe(now.replace('TWO', 'two'));
  });
  it('keeps CRLF and refuses when the file moved on', () => {
    const { hunks } = parseHunks(diff);
    expect(revertHunk(now.replace(/\n/g, '\r\n'), hunks[0]!)).toBe(now.replace('TWO', 'two').replace(/\n/g, '\r\n'));
    expect(revertHunk(now.replace('TWO', 'Two'), hunks[0]!)).toBeNull();
  });
  it('puts back the final newline when the change removed it', () => {
    const { hunks } = parseHunks(['@@ -1 +1,2 @@', ' a', '+b', '\\ No newline at end of file'].join('\n'));
    expect(revertHunk('a\nb', hunks[0]!)).toBe('a\n');
  });
  it('restores a deleted line', () => {
    const { hunks } = parseHunks(['@@ -1,3 +1,2 @@', ' a', '-b', ' c'].join('\n'));
    expect(revertHunk('a\nc\n', hunks[0]!)).toBe('a\nb\nc\n');
  });
});

describe('gutterMarks', () => {
  it('splits added, modified and deleted lines', async () => {
    const { gutterMarks } = await import('../../src/renderer/src/hunks');
    const diff = ['diff --git a/x b/x', '@@ -1,5 +1,6 @@', ' a', '-b', '+B', ' c', '+new', ' d', '-e', ' f'].join('\n');
    expect(gutterMarks(diff)).toEqual({ added: [4], modified: [2], deleted: [5] });
  });
});
