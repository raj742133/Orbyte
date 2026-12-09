import { describe, expect, it } from 'vitest';
import { projectOrder, stepProject } from '../../src/renderer/src/project-order';
import { EMPTY_LAYOUT } from '../../src/renderer/src/sidebar-layout';

const list = [
  { id: 'default', name: null },
  { id: 'p2', name: 'api' },
  { id: 'p3', name: 'web' },
  { id: 'p4', name: 'docs' },
];

describe('projectOrder', () => {
  it('follows the tab strip in the IDE layout', () => {
    expect(projectOrder(list, 'ide', EMPTY_LAYOUT)).toEqual(['default', 'p2', 'p3', 'p4']);
  });
  it('follows the sidebar in the Chat layout: folders only, dragged order, ungrouped first, then groups', () => {
    const side = { ...EMPTY_LAYOUT, order: ['web', 'api', 'docs'], groups: [{ id: 'g1', name: 'Work' }], groupOf: { web: 'g1' } };
    expect(projectOrder(list, 'chat', side)).toEqual(['p2', 'p4', 'p3']);
  });
  it('falls back to the placeholder project when no folder is open', () => {
    expect(projectOrder([{ id: 'default', name: null }], 'chat', EMPTY_LAYOUT)).toEqual(['default']);
  });
});

describe('stepProject', () => {
  it('wraps both ways and needs two projects', () => {
    expect(stepProject(['a', 'b', 'c'], 'c', 1)).toBe('a');
    expect(stepProject(['a', 'b', 'c'], 'a', -1)).toBe('c');
    expect(stepProject(['a'], 'a', 1)).toBeNull();
    expect(stepProject(['a', 'b'], 'zzz', 1)).toBe('a');
  });
});
