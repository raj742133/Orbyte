// app:// protocol: path containment and production CSP.
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createAppProtocolHandler, PRODUCTION_CSP, resolveAppPath } from '../../src/main/protocol';
import { makeTempDir } from '../fixtures/temp-dirs';

const ROOT = resolve('/srv/renderer');

describe('resolveAppPath', () => {
  it('maps / to index.html', () => expect(resolveAppPath(ROOT, 'app://orbyte/')).toBe(join(ROOT, 'index.html')));
  it('maps nested assets', () => expect(resolveAppPath(ROOT, 'app://orbyte/assets/a.js')).toBe(join(ROOT, 'assets', 'a.js')));

  it.each(['app://orbyte/../secret.txt', 'app://orbyte/%2e%2e/secret.txt', 'app://orbyte/a/../../../secret.txt'])(
    'URL parsing clamps %s inside the root',
    (url) => expect(resolveAppPath(ROOT, url)).toBe(join(ROOT, 'secret.txt')),
  );

  it.each([
    'app://orbyte/%2e%2e%2f%2e%2e%2fwindows',
    'app://orbyte/..%5c..%5cwindows',
    'app://orbyte/C:/Windows/win.ini',
    'app://orbyte/a%00.js',
    'app://orbyte/%E0%A4%A',
    'app://evil/index.html',
    'https://orbyte/index.html',
    'not a url',
  ])('refuses %s', (url) => expect(resolveAppPath(ROOT, url)).toBeNull());
});

describe('protocol handler', () => {
  it('serves files with CSP + nosniff and 404s escapes', async () => {
    const dir = makeTempDir(join(tmpdir(), 'orbyte-proto-'));
    writeFileSync(join(dir, 'index.html'), '<!doctype html>');
    const handle = createAppProtocolHandler(dir);

    const ok = await handle(new Request('app://orbyte/index.html'));
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-security-policy')).toBe(PRODUCTION_CSP);
    expect(ok.headers.get('x-content-type-options')).toBe('nosniff');
    expect(ok.headers.get('content-type')).toMatch(/^text\/html/);

    expect((await handle(new Request('app://orbyte/missing.js'))).status).toBe(404);
  });

  it('production CSP forbids inline script and remote origins', () => {
    expect(PRODUCTION_CSP).toContain("script-src 'self';");
    // Only style-src may allow inline (Monaco injects <style>); no other directive may.
    const inline = PRODUCTION_CSP.split(';').filter((d) => d.includes('unsafe-inline')).map((d) => d.trim().split(' ')[0]);
    expect(inline).toEqual(['style-src']);
    expect(PRODUCTION_CSP).not.toContain('unsafe-eval');
    expect(PRODUCTION_CSP).toContain("object-src 'none'");
    expect(PRODUCTION_CSP).not.toMatch(/https?:/);
    expect(PRODUCTION_CSP).not.toMatch(/\*/);
    // blob: is allowed for video decoding only (attaching a video samples frames from a blob URL); never for scripts, workers or frames.
    expect(PRODUCTION_CSP.match(/[^;]*blob:[^;]*/g)?.map((d) => d.trim())).toEqual(['media-src blob:']);
    expect(PRODUCTION_CSP.replace('media-src blob:', '')).not.toContain('blob:');
    expect(PRODUCTION_CSP).toContain("worker-src 'self';");
  });
});
