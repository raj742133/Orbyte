// TESTING.md #6: router order — channel → origin → size → validate → authorize → call → validate response.
import { describe, expect, it, vi } from 'vitest';
import { createRouter, originOf, type Handlers } from '../../src/main/ipc/router';
import { AppError } from '../../src/main/errors';
import { createRedactor } from '../../src/main/redact';
import { DEFAULT_SETTINGS } from '../../src/shared/schemas/app';

const ORIGIN = 'app://orbyte/index.html';
const SECRET = 'super-secret-value-123';

function makeHandlers(over: Partial<Handlers> = {}): Handlers {
  return {
    'app:getInfo': () => ({ version: '0.1.0', platform: 'win32', safeMode: false, safeModeReason: null, startupMs: 1 }),
    'settings:get': () => DEFAULT_SETTINGS,
    'settings:update': (p) => ({ ...DEFAULT_SETTINGS, ...p }),
    'secrets:status': async () => ({ available: true }),
    'secrets:list': () => [],
    'secrets:store': () => ({ id: '00000000-0000-4000-8000-000000000000', label: 'l', providerId: 'p', createdAt: 1 }),
    'secrets:delete': () => ({ deleted: true }),
    'workspace:open': () => null,
    'workspace:current': () => null,
    'workspace:list': () => ({ entries: [], truncated: false }),
    'workspace:read': () => ({ path: 'a', content: '', encoding: 'utf8', eol: 'lf', hash: 'h', size: 0 }),
    'workspace:write': () => ({ hash: 'h', size: 0 }),
    'git:status': () => ({ isRepo: false, branch: null, files: [] }),
    'git:diff': () => ({ path: 'a', diff: '', truncated: false }),
    'terminal:create': () => ({ id: 1, pid: 1, shell: 'powershell' }),
    'terminal:write': () => null,
    'terminal:resize': () => null,
    'terminal:kill': () => ({ killed: true, survivors: 0 }),
    'providers:list': () => [],
    'providers:add': () => {
      throw new Error('unused');
    },
    'providers:remove': () => ({ deleted: false }),
    'providers:setEnabled': () => {
      throw new Error('unused');
    },
    'providers:route': () => ({
      taskClass: 'general',
      classifiedBy: 'auto',
      classificationReason: 'x',
      selectedProviderId: null,
      selectedLabel: null,
      isManualOverride: false,
      reason: 'x',
      fallbacks: [],
      excluded: [],
      warnings: [],
      routedBy: 'orbyte',
    }),
    ...over,
  };
}

function router(opts: { safe?: boolean; handlers?: Partial<Handlers>; max?: number } = {}) {
  const redactor = createRedactor();
  redactor.register(SECRET);
  return createRouter({
    handlers: makeHandlers(opts.handlers),
    allowedOrigins: ['app://orbyte'],
    isSafeMode: () => opts.safe ?? false,
    redactor,
    maxPayloadBytes: opts.max,
  });
}

describe('originOf', () => {
  it.each([
    ['app://orbyte/index.html', 'app://orbyte'],
    ['APP://ORBYTE/x', 'app://orbyte'],
    ['http://localhost:5173/', 'http://localhost:5173'],
    ['file:///C:/x', null],
    ['not a url', null],
    ['', null],
    [undefined, null],
    [42, null],
  ])('%s → %s', (url, expected) => expect(originOf(url)).toBe(expected));
});

describe('router', () => {
  it('happy path returns validated data', async () => {
    expect(await router()('settings:get', ORIGIN, undefined)).toEqual({ ok: true, data: DEFAULT_SETTINGS });
  });

  it('rejects unknown channels', async () => {
    expect(await router()('fs:readFile', ORIGIN, undefined)).toMatchObject({ ok: false, code: 'UNKNOWN_CHANNEL' });
  });

  it.each([undefined, 'https://evil.example/', 'app://other/', 'file:///C:/index.html', 'null'])('rejects origin %s', async (url) => {
    expect(await router()('settings:get', url, undefined)).toMatchObject({ ok: false, code: 'FORBIDDEN_ORIGIN' });
  });

  it('rejects malformed payloads with VALIDATION', async () => {
    const r = router();
    expect(await r('settings:update', ORIGIN, { theme: 'neon' })).toMatchObject({ ok: false, code: 'VALIDATION' });
    expect(await r('settings:update', ORIGIN, { theme: 'dark', extra: 1 })).toMatchObject({ ok: false, code: 'VALIDATION' });
    expect(await r('settings:get', ORIGIN, { unexpected: true })).toMatchObject({ ok: false, code: 'VALIDATION' });
    expect(await r('secrets:delete', ORIGIN, { id: '../../etc' })).toMatchObject({ ok: false, code: 'VALIDATION' });
  });

  it('rejects oversized payloads before parsing', async () => {
    const handler = vi.fn();
    const r = router({ max: 64, handlers: { 'secrets:store': handler } });
    const res = await r('secrets:store', ORIGIN, { label: 'a', providerId: 'b', value: 'x'.repeat(100) });
    expect(res).toMatchObject({ ok: false, code: 'PAYLOAD_TOO_LARGE' });
    expect(handler).not.toHaveBeenCalled();
  });

  it('treats unserializable payloads as too large', async () => {
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    expect(await router()('settings:update', ORIGIN, cyclic)).toMatchObject({ ok: false, code: 'PAYLOAD_TOO_LARGE' });
  });

  it('blocks write channels in safe mode but allows reads', async () => {
    const r = router({ safe: true });
    expect(await r('settings:update', ORIGIN, { theme: 'dark' })).toMatchObject({ ok: false, code: 'SAFE_MODE' });
    expect(await r('secrets:store', ORIGIN, { label: 'a', providerId: 'b', value: 'v' })).toMatchObject({ ok: false, code: 'SAFE_MODE' });
    expect(await r('settings:get', ORIGIN, undefined)).toMatchObject({ ok: true });
  });

  it('maps AppError to its code and redacts the message', async () => {
    const r = router({
      handlers: {
        'secrets:delete': () => {
          throw new AppError('NOT_FOUND', `missing ${SECRET}`);
        },
      },
    });
    const res = await r('secrets:delete', ORIGIN, { id: '00000000-0000-4000-8000-000000000000' });
    expect(res).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(JSON.stringify(res)).not.toContain(SECRET);
  });

  it('hides unexpected errors behind INTERNAL', async () => {
    const r = router({
      handlers: {
        'settings:get': () => {
          throw new Error(`db exploded with ${SECRET} at C:/Users/x`);
        },
      },
    });
    const res = await r('settings:get', ORIGIN, undefined);
    expect(res).toEqual({ ok: false, code: 'INTERNAL', message: 'Internal error' });
  });

  it('rejects handler responses that break the contract', async () => {
    const r = router({ handlers: { 'settings:get': () => ({ theme: 'dark', accent: 'blue', leaked: SECRET }) as never } });
    expect(await r('settings:get', ORIGIN, undefined)).toEqual({ ok: false, code: 'INTERNAL', message: 'Internal error' });
  });
});
