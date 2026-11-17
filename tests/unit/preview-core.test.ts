// Phase 6 Live Preview helpers: URL discovery, port ownership, bounded redacted diagnostics, request allow-list.
import { describe, expect, it } from 'vitest';
import { checkOwnership, createDiagBuffer, extractLocalTarget, isAllowedRequest, MAX_TABS, nextZoom, parseLoopbackOrigin, parseNetstat, resolveAddress, savedPath } from '../../src/main/preview-core';

describe('extractLocalTarget', () => {
  it.each([
    ['  ➜  Local:   http://localhost:5173/', 'http://localhost:5173'],
    ['\u001b[32mhttp://127.0.0.1:3000\u001b[0m ready', 'http://127.0.0.1:3000'],
    ['listening on https://[::1]:8443/x', 'https://[::1]:8443'],
    ['HTTP://LOCALHOST:80', 'http://localhost:80'],
  ])('%s', (line, origin) => expect(extractLocalTarget(line)?.origin).toBe(origin));

  it.each([
    'Network: http://192.168.1.5:5173/',
    'http://evil.example:80',
    'http://localhost.evil.com:5173',
    'http://localhost:0',
    'http://localhost:99999',
    'no url here',
  ])('rejects %s', (line) => expect(extractLocalTarget(line)).toBeNull());
});

const NETSTAT = [
  '  Proto  Local Address          Foreign Address        State           PID',
  '  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       100',
  '  TCP    0.0.0.0:3000           0.0.0.0:0              LISTENING       200',
  '  TCP    [::1]:4000             [::]:0                 LISTENING       300',
  '  TCP    127.0.0.1:5173         127.0.0.1:50000        ESTABLISHED     100',
].join('\r\n');

describe('port ownership', () => {
  const listeners = parseNetstat(NETSTAT);
  it('parses only LISTENING rows', () => {
    expect(listeners).toEqual([
      { address: '127.0.0.1', port: 5173, pid: 100 },
      { address: '0.0.0.0', port: 3000, pid: 200 },
      { address: '::1', port: 4000, pid: 300 },
    ]);
  });
  it('accepts a loopback listener in the tree', () => {
    expect(checkOwnership(listeners, 5173, new Set([100]))).toEqual({ ok: true, exposed: false });
  });
  it('flags a listener that also reaches beyond loopback', () => {
    expect(checkOwnership(listeners, 3000, new Set([200]))).toEqual({ ok: true, exposed: true });
  });
  it('rejects a port held by a foreign process or nobody', () => {
    expect(checkOwnership(listeners, 5173, new Set([999]))).toMatchObject({ ok: false, reason: expect.stringContaining('did not start') });
    expect(checkOwnership(listeners, 9999, new Set([100]))).toMatchObject({ ok: false });
  });
});

describe('diagnostics buffer', () => {
  it('is bounded, counts drops, caps text and redacts', () => {
    const b = createDiagBuffer((s) => s.replaceAll('SECRET', '[r]'), 3, 10);
    for (let i = 0; i < 5; i++) b.push('console', `m${i} SECRET`);
    const s = b.snapshot();
    expect(s.items).toHaveLength(3);
    expect(s.dropped).toBe(2);
    expect(s.items.map((d) => d.text)).toEqual(['m2 [r]', 'm3 [r]', 'm4 [r]']);
    b.push('server', 'x'.repeat(100));
    expect(b.snapshot().items.at(-1)!.text).toHaveLength(10);
    b.clear();
    expect(b.snapshot()).toEqual({ items: [], dropped: 0 });
  });
});

describe('isAllowedRequest', () => {
  const o = 'http://localhost:5173';
  it('allows own origin, its websocket, and inline schemes', () => {
    for (const u of ['http://localhost:5173/a.js', 'ws://localhost:5173/', 'data:text/plain,x', 'devtools://devtools/bundled/devtools_app.html', 'blob:http://localhost:5173/1']) expect(isAllowedRequest(u, o)).toBe(true);
  });
  it('blocks everything else', () => {
    for (const u of ['http://localhost:5174/', 'http://evil.example/', 'https://localhost:5173/', 'file:///C:/x', 'app://orbyte/', 'garbage']) expect(isAllowedRequest(u, o)).toBe(false);
  });
});

describe('resolveAddress', () => {
  const o = 'http://localhost:5173';
  it.each([
    ['/about', 'http://localhost:5173/about'],
    ['?q=1', 'http://localhost:5173/?q=1'],
    ['#top', 'http://localhost:5173/#top'],
    ['  http://localhost:5173/x/y?z=1  ', 'http://localhost:5173/x/y?z=1'],
    ['HTTP://LOCALHOST:5173/A', 'http://localhost:5173/A'],
  ])('accepts %s', (input, url) => expect(resolveAddress(input, o)).toEqual({ ok: true, url }));

  it.each([
    '',
    '   ',
    'http://localhost:3000/',
    'http://127.0.0.1:5173/',
    'https://localhost:5173/',
    'https://evil.example/',
    'http://localhost:5173@evil.example/',
    'http://user:pw@localhost:5173/',
    'javascript:alert(1)',
    'file:///C:/Windows/win.ini',
    'data:text/html,hi',
    'localhost:5173/x',
    '//evil.example/x',
    'about',
    'http://localhost:5173/' + 'a'.repeat(2100),
  ])('rejects %j with a message', (input) => {
    const r = resolveAddress(input, o);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message.length).toBeGreaterThan(5);
  });

  it('caps tabs at a small number', () => expect(MAX_TABS).toBeGreaterThan(1));
});

describe('nextZoom', () => {
  it('steps by 10% without float drift', () => {
    let z = 1;
    for (let i = 0; i < 7; i++) z = nextZoom(z, 'in');
    expect(z).toBe(1.7);
    for (let i = 0; i < 3; i++) z = nextZoom(z, 'out');
    expect(z).toBe(1.4);
  });
  it('clamps to 50%..300% and resets to 100%', () => {
    expect(nextZoom(0.5, 'out')).toBe(0.5);
    expect(nextZoom(3, 'in')).toBe(3);
    expect(nextZoom(2.3, 'reset')).toBe(1);
  });
});

describe('savedPath', () => {
  const o = 'http://localhost:5173';
  it('keeps path, query and hash of an origin page', () => expect(savedPath('http://localhost:5173/a/b?x=1#h', o)).toBe('/a/b?x=1#h'));
  it('drops anything off the verified origin', () => {
    expect(savedPath('http://localhost:3000/a', o)).toBeNull();
    expect(savedPath('https://evil.example/', o)).toBeNull();
    expect(savedPath('', o)).toBeNull();
  });
});

describe('parseLoopbackOrigin', () => {
  it('accepts loopback hosts on any port, with or without a scheme', () => {
    for (const [i, o] of [['localhost:5173', 'http://localhost:5173'], ['http://127.0.0.1:8080/x?y=1', 'http://127.0.0.1:8080'], ['[::1]:3000', 'http://[::1]:3000'], ['https://localhost', 'https://localhost']] as const) {
      const r = parseLoopbackOrigin(i);
      expect(r.ok && r.target.origin).toBe(o);
    }
  });
  it('rejects other hosts, schemes, credentials and empty input', () => {
    for (const i of ['', 'example.com', 'http://192.168.1.2:3000', 'http://localhost.evil.com', 'file:///etc/passwd', 'ftp://localhost', 'http://u:p@localhost:1', 'javascript:alert(1)']) {
      expect(parseLoopbackOrigin(i).ok, i).toBe(false);
    }
  });
});
