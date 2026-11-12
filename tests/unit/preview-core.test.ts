// Phase 6 Live Preview helpers: URL discovery, port ownership, bounded redacted diagnostics, request allow-list.
import { describe, expect, it } from 'vitest';
import { checkOwnership, createDiagBuffer, extractLocalTarget, isAllowedRequest, parseNetstat } from '../../src/main/preview-core';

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
    for (const u of ['http://localhost:5173/a.js', 'ws://localhost:5173/', 'data:text/plain,x', 'blob:http://localhost:5173/1']) expect(isAllowedRequest(u, o)).toBe(true);
  });
  it('blocks everything else', () => {
    for (const u of ['http://localhost:5174/', 'http://evil.example/', 'https://localhost:5173/', 'file:///C:/x', 'app://orbyte/', 'garbage']) expect(isAllowedRequest(u, o)).toBe(false);
  });
});
