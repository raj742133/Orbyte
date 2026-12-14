// GitLens and Git Graph extensions: blame and graph-log parsing, lane layout, and the blame age text.
import { describe, expect, it } from 'vitest';
import { parseBlame, parseGraphLog } from '../../src/main/git';
import { layoutGraph } from '../../src/renderer/src/git-graph-layout';

const H = (c: string) => c.repeat(40);

describe('parseBlame', () => {
  it('reads author, time and summary, and marks uncommitted lines', () => {
    const out = `${H('a')} 3 3 1\nauthor Ada Lovelace\nauthor-mail <ada@example.com>\nauthor-time 1700000000\nsummary Fix the loop\nfilename x.ts\n\tcode`;
    expect(parseBlame(out)).toEqual({ hash: H('a'), short: 'aaaaaaa', author: 'Ada Lovelace', date: new Date(1700000000 * 1000).toISOString(), summary: 'Fix the loop', uncommitted: false });
    expect(parseBlame(`${H('0')} 1 1 1\nauthor Not Committed Yet\nauthor-time 1\nsummary Version of x\n`)?.uncommitted).toBe(true);
    expect(parseBlame('fatal: no such path')).toBeNull();
  });
});

describe('git graph', () => {
  it('parses refs and parents', () => {
    const out = `${H('b')}\x1f${H('a')}\x1fAda\x1f2024-01-02T00:00:00Z\x1fHEAD -> main, tag: v1\x1fSecond\x1e\n${H('a')}\x1f\x1fAda\x1f2024-01-01T00:00:00Z\x1f\x1fFirst\x1e`;
    const commits = parseGraphLog(out);
    expect(commits.map((c) => [c.short, c.parents.length, c.refs])).toEqual([['bbbbbbb', 1, ['HEAD → main', 'tag: v1']], ['aaaaaaa', 0, []]]);
  });
  it('lays a branch and merge out in two lanes', () => {
    // m merges f into b; f and b both come from a.
    const rows = layoutGraph([
      { hash: 'm', parents: ['b', 'f'] },
      { hash: 'f', parents: ['a'] },
      { hash: 'b', parents: ['a'] },
      { hash: 'a', parents: [] },
    ]);
    expect(rows.map((r) => r.lane)).toEqual([0, 1, 0, 0]);
    expect(rows[0]!.below).toEqual(['b', 'f']);
    expect(rows[3]!.below).toEqual([]);
  });
});
