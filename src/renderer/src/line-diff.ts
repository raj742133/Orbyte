// Line-level change detection for the live "the agent is editing this file" highlight. Pure functions, no I/O.
// `added` are 1-based line numbers in the NEW text; `removed` are the new-text lines that a deletion sits just before
// (so a marker can be drawn in the gutter), also 1-based and clamped to the file.

export interface LineChanges {
  added: number[];
  removed: number[];
}

const MAX_CELLS = 4_000_000;

const split = (t: string): string[] => (t === '' ? [] : t.replace(/\r\n/g, '\n').split('\n'));

/** Changed lines between two versions of a file. Trims the common head and tail, then runs an LCS on what is left. */
export function changedLines(prev: string, next: string): LineChanges {
  const a = split(prev);
  const b = split(next);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const am = a.slice(head, a.length - tail);
  const bm = b.slice(head, b.length - tail);
  const added: number[] = [];
  const removed: number[] = [];
  if (am.length * bm.length > MAX_CELLS) {
    // Too large for an exact answer: treat the whole differing middle as replaced.
    for (let i = 0; i < bm.length; i++) added.push(head + i + 1);
    if (am.length && !bm.length) removed.push(Math.min(head + 1, Math.max(b.length, 1)));
    return { added, removed };
  }
  // lcs[i][j] = length of the longest common subsequence of am[i..] and bm[j..]
  const w = bm.length + 1;
  const lcs = new Uint32Array((am.length + 1) * w);
  for (let i = am.length - 1; i >= 0; i--) {
    for (let j = bm.length - 1; j >= 0; j--) {
      lcs[i * w + j] = am[i] === bm[j] ? lcs[(i + 1) * w + j + 1]! + 1 : Math.max(lcs[(i + 1) * w + j]!, lcs[i * w + j + 1]!);
    }
  }
  let i = 0;
  let j = 0;
  while (i < am.length || j < bm.length) {
    if (i < am.length && j < bm.length && am[i] === bm[j]) {
      i++;
      j++;
    } else if (j < bm.length && (i === am.length || lcs[i * w + j + 1]! >= lcs[(i + 1) * w + j]!)) {
      added.push(head + j + 1);
      j++;
    } else {
      removed.push(Math.min(head + j + 1, Math.max(b.length, 1)));
      i++;
    }
  }
  return { added, removed: [...new Set(removed)] };
}

/** Added and removed lines from a unified diff (`git diff` output), by new-side line number. */
export function unifiedChanges(diff: string): LineChanges {
  const added: number[] = [];
  const removed: number[] = [];
  let line = 0;
  let inHunk = false;
  for (const raw of diff.split('\n')) {
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (h) {
      line = Number(h[1]);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (raw.startsWith('+')) added.push(line++);
    else if (raw.startsWith('-')) removed.push(Math.max(line, 1));
    else if (raw.startsWith(' ')) line++;
  }
  return { added, removed: [...new Set(removed)] };
}

/** Every line of a text (a file the agent just created). */
export function allLines(text: string): LineChanges {
  return { added: split(text).map((_, i) => i + 1), removed: [] };
}

export const hasChanges = (c: LineChanges): boolean => c.added.length > 0 || c.removed.length > 0;
