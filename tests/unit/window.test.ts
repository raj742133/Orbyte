// TESTING.md #3: window factory security options.
import { describe, expect, it } from 'vitest';
import { allowedOrigins, APP_ORIGIN, createWindowOptions } from '../../src/main/window';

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
