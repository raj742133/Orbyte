import { describe, expect, it } from 'vitest';
import { checkPlan, pathsOverlap, readyNodes, skippedAfter } from '../../src/main/mission/dag';
import type { NodeState } from '../../src/shared/schemas/mission';

const n = (id: string, o: Record<string, unknown> = {}) => ({ id, title: id, prompt: `do ${id}`, ...o });
const plan = (nodes: unknown[], extra: Record<string, unknown> = {}) => ({ title: 't', nodes, ...extra });
const msg = (x: unknown) => {
  const r = checkPlan(x);
  return r.ok ? '' : r.errors.join(' ');
};

describe('Mission plan checks', () => {
  it('accepts a diamond and returns layers in dependency order', () => {
    const r = checkPlan(plan([n('a'), n('b', { dependsOn: ['a'], ownedPaths: ['src/b'] }), n('c', { dependsOn: ['a'], ownedPaths: ['src/c'] }), n('d', { dependsOn: ['b', 'c'] })]));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.layers).toEqual([['a'], ['b', 'c'], ['d']]);
      expect(r.plan.concurrency).toBe(2);
    }
  });
  it('rejects cycles, self and unknown dependencies, duplicate ids', () => {
    expect(msg(plan([n('a', { dependsOn: ['b'] }), n('b', { dependsOn: ['a'] })]))).toContain('cycle');
    expect(msg(plan([n('a', { dependsOn: ['a'] })]))).toContain('itself');
    expect(msg(plan([n('a', { dependsOn: ['zzz'] })]))).toContain('unknown');
    expect(msg(plan([n('a'), n('a')]))).toContain('Duplicate');
  });
  it('rejects unordered nodes that own overlapping paths but allows ordered ones', () => {
    expect(checkPlan(plan([n('a', { ownedPaths: ['src'] }), n('b', { ownedPaths: ['src/x.ts'] })])).ok).toBe(false);
    expect(checkPlan(plan([n('a', { ownedPaths: ['src'] }), n('b', { dependsOn: ['a'], ownedPaths: ['src/x.ts'] })])).ok).toBe(true);
  });
  it('rejects unsafe owned paths, a concurrency above the hard cap, and unknown fields', () => {
    for (const p of ['../x', '/etc', 'C:/x', 'a/../../b']) expect(checkPlan(plan([n('a', { ownedPaths: [p] })])).ok).toBe(false);
    expect(checkPlan(plan([n('a')], { concurrency: 9 })).ok).toBe(false);
    expect(checkPlan(plan([n('a', { extra: 1 })])).ok).toBe(false);
  });
  it('path overlap is segment-aware and case-insensitive', () => {
    expect(pathsOverlap('src/app', 'src/app/x.ts')).toBe(true);
    expect(pathsOverlap('src/app', 'src/apple')).toBe(false);
    expect(pathsOverlap('SRC\\a', 'src/a')).toBe(true);
  });
  it('readyNodes honours dependencies and slots; failures skip their dependents', () => {
    const r = checkPlan(plan([n('a'), n('b'), n('c', { dependsOn: ['a'] }), n('d', { dependsOn: ['c'] })]));
    if (!r.ok) throw new Error('plan');
    const st = new Map<string, NodeState>();
    expect(readyNodes(r.plan, st, 1)).toEqual(['a']);
    expect(readyNodes(r.plan, st, 5)).toEqual(['a', 'b']);
    st.set('a', 'failed');
    expect(skippedAfter(r.plan, st).sort()).toEqual(['c', 'd']);
    expect(readyNodes(r.plan, new Map<string, NodeState>([['a', 'done']]), 5)).toEqual(['b', 'c']);
  });
});
