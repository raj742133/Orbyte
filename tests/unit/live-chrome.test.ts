// Live Chrome navigation gate and input schema. The CDP/process side needs a real Chrome and is covered by a manual check.
import { describe, expect, it } from 'vitest';
import { gateUrl } from '../../src/main/live-chrome';
import { ChromeInput } from '../../src/shared/schemas/chrome';

describe('gateUrl', () => {
  const none = new Set<string>();
  it('lets loopback and inline content through without asking', () => {
    for (const u of ['http://localhost:5173/', 'http://127.0.0.1:3000/a?b=1', 'http://[::1]:8080/', 'about:blank', 'data:text/html,hi', 'blob:http://localhost:1/x']) expect(gateUrl(u, none), u).toBe('allow');
  });
  it('asks for other web origins and remembers an approved one', () => {
    expect(gateUrl('https://example.com/x', none)).toBe('ask');
    expect(gateUrl('https://example.com/y', new Set(['https://example.com']))).toBe('allow');
    expect(gateUrl('https://example.com:8443/y', new Set(['https://example.com']))).toBe('ask');
  });
  it('denies files, browser pages, odd schemes, credentials and junk', () => {
    for (const u of ['file:///C:/secret.txt', 'chrome://settings', 'javascript:alert(1)', 'ftp://localhost/', 'http://u:p@localhost:1/', 'not a url']) expect(gateUrl(u, none), u).toBe('deny');
  });
});

describe('ChromeInput', () => {
  it('accepts well-formed input and rejects extras and out-of-range values', () => {
    expect(ChromeInput.safeParse({ kind: 'mouse', type: 'down', x: 10, y: 20 }).success).toBe(true);
    expect(ChromeInput.safeParse({ kind: 'key', type: 'down', key: 'Enter' }).success).toBe(true);
    expect(ChromeInput.safeParse({ kind: 'mouse', type: 'down', x: -1, y: 20 }).success).toBe(false);
    expect(ChromeInput.safeParse({ kind: 'resize', width: 10, height: 10 }).success).toBe(false);
    expect(ChromeInput.safeParse({ kind: 'eval', code: 'x' }).success).toBe(false);
    expect(ChromeInput.safeParse({ kind: 'key', type: 'up', key: 'a', extra: 1 }).success).toBe(false);
  });
});
