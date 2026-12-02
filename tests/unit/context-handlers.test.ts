// Handler wiring for the context channels: each reaches the service with the right arguments, and none runs without an open folder.
import { describe, expect, it } from 'vitest';
import { contextHandlers } from '../../src/main/context/handlers';

type Call = { method: string; args: unknown[] };
function fakeService() {
  const calls: Call[] = [];
  const svc = new Proxy({}, { get: (_t, method: string) => (...args: unknown[]) => (calls.push({ method, args }), { ok: method }) });
  return { svc: svc as never, calls };
}
const WS = { root: 'C:/p' } as never;

describe('contextHandlers wiring', () => {
  it('context:preview, projectionApply and projectionRemove call the service with the open workspace', async () => {
    const { svc, calls } = fakeService();
    const h = contextHandlers(svc, () => WS);
    await h['context:preview']({ providerKind: 'agent-cli' } as never);
    await h['context:projectionApply']({ target: 'CLAUDE.md', beforeSha: null } as never);
    await h['context:projectionRemove'](undefined as never);
    expect(calls.map((c) => c.method)).toEqual(['buildInjection', 'projectionApply', 'projectionRemove']);
    expect(calls[0]!.args[0]).toBe(WS);
    expect(calls[1]!.args[1]).toEqual({ target: 'CLAUDE.md', beforeSha: null });
    expect(calls[2]!.args[0]).toBe(WS);
  });

  it('refuses to run any service-backed handler when no folder is open', async () => {
    const { svc, calls } = fakeService();
    const h = contextHandlers(svc, () => null);
    const reqs: Record<string, unknown> = {
      'context:status': undefined,
      'context:preview': { providerKind: 'claude-code' },
      'context:projectionPlan': undefined,
      'context:projectionApply': { target: 'CLAUDE.md', beforeSha: null },
      'context:projectionRemove': undefined,
      'context:inboxIngest': undefined,
      'context:outside': undefined,
    };
    for (const [ch, req] of Object.entries(reqs)) {
      const fn = (h as Record<string, (r: unknown) => unknown>)[ch]!;
      await expect((async () => fn(req))(), ch).rejects.toMatchObject({ code: 'NO_WORKSPACE' });
    }
    expect(calls).toEqual([]);
  });
});
