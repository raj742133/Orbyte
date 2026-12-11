import { describe, expect, it, vi } from 'vitest';
import { scopedApi } from '../../../src/renderer/src/project-api';
import type { OrbyteBridge } from '../../../src/shared/ipc/api';

const fake = () => {
  const calls: Record<string, unknown> = {};
  const rec = (k: string) => vi.fn(async (a?: unknown) => ((calls[k] = a), { ok: true }));
  const api = {
    workspace: { read: rec('workspace.read') },
    tasks: { run: rec('tasks.run'), list: rec('tasks.list') },
    providers: { list: rec('providers.list') },
    events: { on: vi.fn() },
  } as unknown as OrbyteBridge;
  return { api, calls };
};

describe('scopedApi', () => {
  it('adds the project id to scoped channels only', async () => {
    const { api, calls } = fake();
    const s = scopedApi(api, 'p2');
    await s.workspace.read({ path: 'a' });
    await s.tasks.run({ providerId: 'x', prompt: 'y' } as never);
    await s.tasks.list();
    await s.providers.list();
    expect(calls['workspace.read']).toEqual({ path: 'a', projectId: 'p2' });
    expect(calls['tasks.run']).toMatchObject({ projectId: 'p2' });
    expect(calls['tasks.list']).toEqual({ projectId: 'p2' });
    expect(calls['providers.list']).toBeUndefined();
  });
  it('works on a frozen bridge like the one the preload exposes', async () => {
    const { api, calls } = fake();
    const frozen = Object.freeze(Object.fromEntries(Object.entries(api).map(([k, v]) => [k, Object.freeze(v)]))) as unknown as OrbyteBridge;
    await scopedApi(frozen, 'p1').workspace.read({ path: 'b' });
    expect(calls['workspace.read']).toEqual({ path: 'b', projectId: 'p1' });
  });
  it('sends no id for the default project and leaves events alone', () => {
    const { api } = fake();
    expect(scopedApi(api, 'default')).toBe(api);
    expect(scopedApi(api, 'p2').events).toBe(api.events);
  });
});
