// TESTING.md #6 (fuzz): random payloads on every channel never throw, never reach a handler invalid, and never leak.
import { describe, expect, it } from 'vitest';
import { createRouter, type Handlers } from '../../src/main/ipc/router';
import { createRedactor } from '../../src/main/redact';
import { CHANNELS } from '../../src/shared/ipc/channels';
import { CONTRACT } from '../../src/shared/ipc/contract';
import { DEFAULT_SETTINGS } from '../../src/shared/schemas/app';

// Deterministic PRNG so failures are reproducible.
function rng(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}
function randomValue(r: () => number, depth = 0): unknown {
  const pick = Math.floor(r() * (depth > 2 ? 7 : 10));
  switch (pick) {
    case 0: return undefined;
    case 1: return null;
    case 2: return r() < 0.5;
    case 3: return [0, -1, 1e308, NaN, Infinity, -0][Math.floor(r() * 6)];
    case 4: return ['', 'dark', 'blue', '../../etc/passwd', '__proto__', '\u0000', 'x'.repeat(Math.floor(r() * 5000))][Math.floor(r() * 7)];
    case 5: return BigInt(1);
    case 6: return Symbol('s');
    case 7: return Array.from({ length: Math.floor(r() * 4) }, () => randomValue(r, depth + 1));
    default: {
      const keys = ['theme', 'accent', 'id', 'label', 'providerId', 'value', '__proto__', 'constructor', 'extra'];
      const o: Record<string, unknown> = {};
      for (let i = 0; i < Math.floor(r() * 5); i++) o[keys[Math.floor(r() * keys.length)]!] = randomValue(r, depth + 1);
      return o;
    }
  }
}

describe('IPC fuzz', () => {
  it('2000 random payloads: router always resolves to a valid Result and handlers only see valid input', async () => {
    const redactor = createRedactor();
    redactor.register('fuzz-secret-zzz');
    const seen: Array<[string, unknown]> = [];
    const track = <T,>(c: string, v: T) => (p: unknown) => {
      seen.push([c, p]);
      if (c === 'settings:get') throw new Error('boom fuzz-secret-zzz');
      return v;
    };
    const handlers = {
      'app:getInfo': track('app:getInfo', { version: '0', platform: 'x', safeMode: false, safeModeReason: null, startupMs: null }),
      'settings:get': track('settings:get', DEFAULT_SETTINGS),
      'settings:update': track('settings:update', DEFAULT_SETTINGS),
      'secrets:status': track('secrets:status', { available: true }),
      'secrets:list': track('secrets:list', []),
      'secrets:store': track('secrets:store', { id: '00000000-0000-4000-8000-000000000000', label: 'l', providerId: 'p', createdAt: 1 }),
      'secrets:delete': track('secrets:delete', { deleted: false }),
      'workspace:open': track('workspace:open', null),
      'workspace:current': track('workspace:current', null),
      'workspace:list': track('workspace:list', { entries: [], truncated: false }),
      'workspace:read': track('workspace:read', { path: 'a', content: '', encoding: 'utf8', eol: 'lf', hash: 'h', size: 0 }),
      'workspace:write': track('workspace:write', { hash: 'h', size: 0 }),
      'workspace:mkdir': track('workspace:mkdir', { ok: true }),
      'workspace:rename': track('workspace:rename', { ok: true }),
      'workspace:delete': track('workspace:delete', { ok: true }),
      'workspace:reveal': track('workspace:reveal', { ok: true }),
      'workspace:files': track('workspace:files', { files: [], truncated: false }),
      'workspace:search': track('workspace:search', { matches: [], truncated: false }),
      'git:status': track('git:status', { isRepo: false, branch: null, files: [] }),
      'git:diff': track('git:diff', { path: 'a', diff: '', truncated: false }),
      'git:stage': track('git:stage', { ok: true }),
      'git:unstage': track('git:unstage', { ok: true }),
      'git:commit': track('git:commit', { ok: true }),
      'terminal:create': track('terminal:create', { id: 1, pid: 1, shell: 'powershell' }),
      'terminal:write': track('terminal:write', null),
      'terminal:resize': track('terminal:resize', null),
      'terminal:kill': track('terminal:kill', { killed: true, survivors: 0 }),
    } as unknown as Handlers;
    const dispatch = createRouter({ handlers, allowedOrigins: ['app://orbyte'], isSafeMode: () => false, redactor });
    const r = rng(1234);
    const channels = [...CHANNELS, 'unknown:x', '__proto__', 'constructor'];

    for (let i = 0; i < 2000; i++) {
      const channel = channels[Math.floor(r() * channels.length)]!;
      const origin = r() < 0.8 ? 'app://orbyte/index.html' : (randomValue(r) as string);
      const res = await dispatch(channel, origin, randomValue(r));
      expect(typeof res).toBe('object');
      expect(typeof res.ok).toBe('boolean');
      expect(JSON.stringify(res, (_k, v) => (typeof v === 'bigint' ? String(v) : v))).not.toContain('fuzz-secret-zzz');
    }
    for (const [c, p] of seen) {
      expect(CONTRACT[c as keyof typeof CONTRACT].request.safeParse(p).success, c).toBe(true);
    }
  });

  it('prototype pollution attempts do not pollute Object.prototype', async () => {
    const dispatch = createRouter({
      handlers: { 'settings:update': (p: unknown) => ({ ...DEFAULT_SETTINGS, ...(p as object) }) } as unknown as Handlers,
      allowedOrigins: ['app://orbyte'],
      isSafeMode: () => false,
    });
    await dispatch('settings:update', 'app://orbyte/', JSON.parse('{"__proto__":{"polluted":true},"theme":"dark"}'));
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });
});
