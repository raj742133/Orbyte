// Phase 3: Model Router. Pure function, so every case is deterministic.
import { describe, expect, it } from 'vitest';
import { classifyTask, routeTask } from '../../src/main/providers/router';
import { unknownCapabilities, type Provider } from '../../src/shared/schemas/providers';

function prov(over: Partial<Provider> & { id: string }): Provider {
  return {
    label: over.id,
    kind: 'gradio-space',
    target: 'owner/space',
    secretRefId: null,
    billing: 'free',
    privacy: 'hosted-private',
    latencyMs: 'unknown',
    enabled: true,
    capabilities: unknownCapabilities(),
    quotaNotice: null,
    createdAt: 1,
    ...over,
  } as Provider;
}
const UU = { pub: '00000000-0000-4000-8000-000000000001', paid: '00000000-0000-4000-8000-000000000002', nope: '00000000-0000-4000-8000-000000000003', a: '00000000-0000-4000-8000-00000000000a' };
const supported = (...keys: Array<'streaming' | 'toolCalling' | 'vision' | 'cancellation'>) => {
  const c = unknownCapabilities();
  for (const k of keys) c[k] = { state: 'supported', evidence: 'test', verifiedAt: 1 };
  return c;
};

describe('classifyTask', () => {
  it('single pattern wins', () => {
    expect(classifyTask('Please refactor this function').taskClass).toBe('code-edit');
    expect(classifyTask('explain how this works').taskClass).toBe('explain');
  });
  it('no match or ambiguity falls back to general with a reason', () => {
    expect(classifyTask('banana').taskClass).toBe('general');
    const amb = classifyTask('review and fix this');
    expect(amb.taskClass).toBe('general');
    expect(amb.reason).toMatch(/Ambiguous/);
  });
});

describe('routeTask', () => {
  const base = { prompt: 'hello there world' };

  it('no providers: no selection, explained', () => {
    const d = routeTask(base as never, []);
    expect(d.selectedProviderId).toBeNull();
    expect(d.reason).toMatch(/No providers/);
    expect(d.routedBy).toBe('orbyte');
  });

  it('privacy ceiling excludes public and unknown by default, with reasons', () => {
    const d = routeTask(base as never, [prov({ id: 'pub', privacy: 'hosted-public' }), prov({ id: 'unk', privacy: 'unknown' }), prov({ id: 'ok' })]);
    expect(d.selectedProviderId).toBe('ok');
    expect(d.excluded.map((e) => e.providerId).sort()).toEqual(['pub', 'unk']);
    expect(d.excluded.every((e) => e.reason.length > 0)).toBe(true);
  });

  it('local-only admits only local providers', () => {
    const d = routeTask({ ...base, privacyCeiling: 'local-only' } as never, [prov({ id: 'h' }), prov({ id: 'l', privacy: 'local' })]);
    expect(d.selectedProviderId).toBe('l');
    expect(d.excluded.map((e) => e.providerId)).toEqual(['h']);
  });

  it('billing ceiling defaults to free; unknown billing is excluded', () => {
    const d = routeTask(base as never, [prov({ id: 'q', billing: 'quota' }), prov({ id: 'p', billing: 'paid' }), prov({ id: 'u', billing: 'unknown' }), prov({ id: 'f' })]);
    expect(d.selectedProviderId).toBe('f');
    expect(d.excluded.map((e) => e.providerId).sort()).toEqual(['p', 'q', 'u']);
    const d2 = routeTask({ ...base, billingCeiling: 'quota' } as never, [prov({ id: 'q', billing: 'quota' }), prov({ id: 'p', billing: 'paid' })]);
    expect(d2.selectedProviderId).toBe('q');
  });

  it('unknown capability never satisfies a requirement; supported does', () => {
    const d = routeTask({ ...base, require: ['streaming'] } as never, [prov({ id: 'a' }), prov({ id: 'b', capabilities: supported('streaming') })]);
    expect(d.selectedProviderId).toBe('b');
    expect(d.excluded.find((e) => e.providerId === 'a')?.reason).toMatch(/streaming is unknown/);
  });

  it('latency: unknown latency is excluded when a limit is set', () => {
    const d = routeTask({ ...base, maxLatencyMs: 1000 } as never, [prov({ id: 'u' }), prov({ id: 'slow', latencyMs: 5000 }), prov({ id: 'fast', latencyMs: 500 })]);
    expect(d.selectedProviderId).toBe('fast');
    expect(d.excluded).toHaveLength(2);
  });

  it('disabled providers are excluded', () => {
    const d = routeTask(base as never, [prov({ id: 'off', enabled: false })]);
    expect(d.selectedProviderId).toBeNull();
    expect(d.excluded[0]!.reason).toMatch(/disabled/);
  });

  it('ranking is deterministic: billing, then privacy, then age, then id; fallbacks are only eligible providers', () => {
    const ps = [
      prov({ id: 'c', billing: 'quota', createdAt: 1 }),
      prov({ id: 'b', privacy: 'hosted-private', createdAt: 2 }),
      prov({ id: 'a', privacy: 'local', createdAt: 3 }),
      prov({ id: 'x', privacy: 'hosted-public' }),
    ];
    const req = { ...base, billingCeiling: 'quota' } as never;
    const d = routeTask(req, ps);
    expect(d.selectedProviderId).toBe('a');
    expect(d.fallbacks).toEqual(['b', 'c']);
    expect(routeTask(req, [...ps].reverse())).toEqual(d);
  });

  it('manual override cannot cross the privacy or billing boundary', () => {
    const ps = [prov({ id: UU.pub, privacy: 'hosted-public' }), prov({ id: UU.paid, billing: 'paid' })];
    for (const id of ['pub', 'paid']) {
      const d = routeTask({ ...base, providerId: UU[id as 'pub' | 'paid'] } as never, ps);
      expect(d.selectedProviderId).toBeNull();
      expect(d.isManualOverride).toBe(true);
      expect(d.reason).toMatch(/refused/);
    }
  });

  it('manual override of an unknown id is refused; of a capability gap is allowed with a warning', () => {
    expect(routeTask({ ...base, providerId: UU.nope } as never, [prov({ id: UU.a })]).reason).toMatch(/not found/);
    const d = routeTask({ ...base, providerId: UU.a, require: ['vision'] } as never, [prov({ id: UU.a })]);
    expect(d.selectedProviderId).toBe(UU.a);
    expect(d.warnings.join(' ')).toMatch(/vision is unknown/);
  });

  it('manual task class is recorded as manual', () => {
    const d = routeTask({ ...base, taskClass: 'review' } as never, [prov({ id: 'a' })]);
    expect(d).toMatchObject({ taskClass: 'review', classifiedBy: 'manual' });
  });

  it('quota notice surfaces as a warning for the selected provider', () => {
    const d = routeTask(base as never, [prov({ id: 'z', kind: 'gradio-zerogpu', quotaNotice: 'ZeroGPU notice' })]);
    expect(d.warnings).toContain('ZeroGPU notice');
  });
});
