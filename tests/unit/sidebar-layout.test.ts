import { describe, expect, it } from 'vitest';
import { byOrder, moveBefore, sanitize, sections } from '../../src/renderer/src/sidebar-layout';

describe('sidebar layout', () => {
  it('moves an item before another or to the end', () => {
    expect(moveBefore(['a', 'b', 'c'], 'c', 'a')).toEqual(['c', 'a', 'b']);
    expect(moveBefore(['a', 'b', 'c'], 'a', null)).toEqual(['b', 'c', 'a']);
    expect(moveBefore(['a'], 'z', 'a')).toEqual(['z', 'a']);
  });
  it('sorts by saved order, unknown first', () => {
    expect(byOrder(['x', 'a', 'b'], (s) => s, ['b', 'a'])).toEqual(['x', 'b', 'a']);
  });
  it('splits folders into ungrouped and groups', () => {
    const l = sanitize({ groups: [{ id: 'g', name: 'Work' }], groupOf: { b: 'g', c: 'missing' }, order: ['c', 'b', 'a'] });
    expect(l.groupOf).toEqual({ b: 'g' });
    expect(sections(['a', 'b', 'c'], (s) => s, l).map((s) => [s.group?.name ?? null, s.items])).toEqual([
      [null, ['c', 'a']],
      ['Work', ['b']],
    ]);
  });
  it('drops junk from storage', () => {
    expect(sanitize({ groups: [1, { id: 3 }], closed: ['t', 4] })).toMatchObject({ groups: [], closed: ['t'] });
  });
});
