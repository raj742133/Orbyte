import { describe, expect, it } from 'vitest';
import { createProjectRegistry, scopedHandlers } from '../../src/main/project-registry';
import type { ProjectContext } from '../../src/main/project-context';
import { CONTRACT } from '../../src/shared/ipc/contract';

const fake = (id: string, busy = false) => {
  const calls: string[] = [];
  const ctx = { id, busy, async shutdown() { calls.push('shutdown'); } } as unknown as ProjectContext;
  return { ctx, calls };
};

describe('project registry', () => {
  it('defaults to the default project and rejects unknown or duplicate ids', async () => {
    const r = createProjectRegistry();
    const a = fake('default');
    r.add(a.ctx);
    expect(r.get()).toBe(a.ctx);
    expect(() => r.get('nope')).toThrow(/Unknown project/);
    expect(() => r.add(fake('default').ctx)).toThrow(/already open/);
  });

  it('shuts down only the removed project and reports busy across projects', async () => {
    const r = createProjectRegistry();
    const a = fake('default');
    const b = fake('b', true);
    r.add(a.ctx);
    r.add(b.ctx);
    expect(r.busy).toBe(true);
    expect(await r.remove('b')).toBe(true);
    expect(b.calls).toEqual(['shutdown']);
    expect(a.calls).toEqual([]);
    expect(await r.remove('b')).toBe(false);
  });

  it('routes a scoped call by projectId and strips it before the handler', async () => {
    const r = createProjectRegistry();
    r.add(fake('default').ctx);
    r.add(fake('p2').ctx);
    const seen: Array<[string, unknown]> = [];
    const h = scopedHandlers(r, ['workspace:read', 'workspace:current'], (c) => ({
      'workspace:read': (req: { path: string }) => { seen.push([c.id, req]); return Promise.resolve({ path: req.path } as never); },
      'workspace:current': () => { seen.push([c.id, undefined]); return null; },
    }));
    await h['workspace:read']({ path: 'a.txt', projectId: 'p2' } as never);
    await h['workspace:read']({ path: 'b.txt' } as never);
    h['workspace:current']({ projectId: 'p2' } as never);
    h['workspace:current'](undefined as never);
    expect(seen).toEqual([['p2', { path: 'a.txt' }], ['default', { path: 'b.txt' }], ['p2', undefined], ['default', undefined]]);
    expect(() => h['workspace:current']({ projectId: 'ghost' } as never)).toThrow(/Unknown project/);
  });
});

describe('projectId in the contract', () => {
  it('is optional, validated and strict on scoped channels', () => {
    const read = CONTRACT['workspace:read'].request;
    expect(read.safeParse({ path: 'a' }).success).toBe(true);
    expect(read.safeParse({ path: 'a', projectId: 'p-2_x' }).success).toBe(true);
    expect(read.safeParse({ path: 'a', projectId: '../x' }).success).toBe(false);
    expect(read.safeParse({ path: 'a', extra: 1 }).success).toBe(false);
    const cur = CONTRACT['workspace:current'].request;
    expect(cur.safeParse(undefined).success).toBe(true);
    expect(cur.safeParse({ projectId: 'p2' }).success).toBe(true);
    expect(cur.safeParse({ projectId: '' }).success).toBe(false);
  });
});
