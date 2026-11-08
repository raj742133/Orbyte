// TESTING.md #3: window factory security options.
import { describe, expect, it } from 'vitest';
import { allowedOrigins, APP_ORIGIN, createWindowOptions, devCsp, loopbackOrigin } from '../../src/main/window';

describe('createWindowOptions', () => {
  const wp = createWindowOptions('/x/preload.cjs').webPreferences!;

  it('isolates and sandboxes the renderer', () => {
    expect(wp.contextIsolation).toBe(true);
    expect(wp.sandbox).toBe(true);
    expect(wp.nodeIntegration).toBe(false);
    expect(wp.nodeIntegrationInWorker).toBe(false);
    expect(wp.nodeIntegrationInSubFrames).toBe(false);
    expect(wp.webSecurity).toBe(true);
    expect(wp.allowRunningInsecureContent).toBe(false);
    expect(wp.webviewTag).toBe(false);
    expect(wp.preload).toBe('/x/preload.cjs');
  });
});

describe('allowedOrigins', () => {
  it('production allows only app://orbyte, even if a dev URL leaks into env', () => {
    expect(allowedOrigins(false, 'http://localhost:5173')).toEqual([APP_ORIGIN]);
  });
  it('dev adds the dev server origin only', () => {
    expect(allowedOrigins(true, 'http://localhost:5173/some/path')).toEqual([APP_ORIGIN, 'http://localhost:5173']);
  });
  it('dev without a URL stays production-only', () => {
    expect(allowedOrigins(true, undefined)).toEqual([APP_ORIGIN]);
  });
});

describe('dev server trust', () => {
  it('accepts only a loopback dev server', () => {
    expect(loopbackOrigin('http://127.0.0.1:5173/x')).toBe('http://127.0.0.1:5173');
    expect(loopbackOrigin('http://[::1]:5173')).toBe('http://[::1]:5173');
    for (const bad of ['http://evil.example:5173', 'http://localhost.evil.example', 'file:///c:/x', 'app://orbyte', 'nonsense', undefined]) {
      expect(loopbackOrigin(bad)).toBeNull();
    }
    expect(allowedOrigins(true, 'https://evil.example')).toEqual([APP_ORIGIN]);
  });
  it('dev CSP names only that origin and has no remote sources', () => {
    const csp = devCsp('http://localhost:5173');
    expect(csp).toContain("connect-src 'self' http://localhost:5173 ws://localhost:5173");
    expect(csp).not.toMatch(/https?:\/\/(?!localhost:5173)/);
    expect(csp).not.toContain('unsafe-eval');
  });
});
