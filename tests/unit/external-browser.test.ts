import http from 'node:http';
import { existsSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkUrl, createExternalBrowser } from '../../src/main/external-browser';

const chrome = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);

describe('external browser', () => {
  it('only accepts plain http(s) URLs', () => {
    expect(() => checkUrl('file:///c:/x')).toThrow();
    expect(() => checkUrl('javascript:alert(1)')).toThrow();
    expect(() => checkUrl('https://u:p@example.com/')).toThrow();
    expect(checkUrl('http://127.0.0.1:3000/a').hostname).toBe('127.0.0.1');
  });

  it('refuses a non-loopback origin until confirmed, without launching Chrome', async () => {
    const asked: string[] = [];
    const b = createExternalBrowser({ confirm: async (o) => (asked.push(o), false), chromePath: 'C:\nope.exe' });
    await expect(b.read('https://example.com/x')).rejects.toThrow(/not approved/);
    expect(asked).toEqual(['https://example.com']);
  });

  describe.skipIf(!chrome)('with a real headless browser', () => {
    let srv: http.Server;
    let port = 0;
    beforeAll(async () => {
      srv = http.createServer((_q, r) => r.setHeader('content-type', 'text/html').end('<title>T1</title><body>hello <b>world</b><script>document.body.append(" js")</script>'));
      await new Promise<void>((res) => srv.listen(0, '127.0.0.1', res));
      port = (srv.address() as { port: number }).port;
    });
    afterAll(() => srv.close());
    it('reads a loopback page without asking', async () => {
      const b = createExternalBrowser({ confirm: async () => { throw new Error('should not ask'); }, chromePath: chrome });
      const p = await b.read(`http://127.0.0.1:${port}/`);
      expect(p.title).toBe('T1');
      expect(p.text).toContain('hello world js');
    }, 60_000);
  });
});
