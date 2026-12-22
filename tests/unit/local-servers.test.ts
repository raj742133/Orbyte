import { describe, expect, it, vi } from 'vitest';
import { addLocalServers, clearLocalServers, findLocalUrls, localServers, plainOutput, shortUrl, subscribeLocalServers, urlScanner } from '../../src/renderer/src/local-servers';

const urls = (s: string) => findLocalUrls(s).map((h) => h.url);

describe('findLocalUrls', () => {
  it('finds what common dev servers print', () => {
    expect(urls('  Local:   http://localhost:5173/')).toEqual(['http://localhost:5173/']);
    expect(urls('Listening on http://127.0.0.1:8000.')).toEqual(['http://127.0.0.1:8000/']);
    expect(urls('Running on http://0.0.0.0:3000 (Press CTRL+C to quit)')).toEqual(['http://localhost:3000/']);
    expect(urls('(http://[::1]:4321/docs)')).toEqual(['http://[::1]:4321/docs']);
  });
  it('gives the columns of the address, without trailing punctuation', () => {
    const line = 'open http://localhost:3000/app, now';
    const [h] = findLocalUrls(line);
    expect(line.slice(h!.start, h!.end)).toBe('http://localhost:3000/app');
  });
  it('ignores other computers and look-alikes', () => {
    for (const s of [
      'http://192.168.1.4:5173/', 'https://example.com:3000/', 'http://localhost.evil.example:3000/', 'http://localhost:3000@evil.example/',
      'http://localhost:80@evil.example', 'http://localhost/', 'http://localhost:99999/', 'http://user@localhost:3000/', 'javascript:http//localhost:3000',
    ]) expect(urls(s), s).toEqual([]);
  });
});

describe('urlScanner', () => {
  it('reads through colours and split chunks, and waits for the address to end', () => {
    const s = urlScanner();
    expect(s.push('  \x1b[32m➜\x1b[39m  Local: \x1b[36mhttp://localhost:\x1b[1m51')).toEqual([]);
    expect(s.push('73\x1b[22m/')).toEqual([]);
    expect(s.push('\x1b[39m\r\n')).toEqual(['http://localhost:5173/']);
  });
  it('forgets what it held after a reset', () => {
    const s = urlScanner();
    s.push('http://localhost:3000/');
    s.reset();
    expect(s.push('\r\n')).toEqual([]);
  });
  it('treats cursor moves as gaps and drops window titles', () => {
    expect(plainOutput('\x1b]0;title\x07a\x1b[4Cb\x1b[31mc')).toBe('a bc');
  });
});

describe('local server list', () => {
  it('keeps one entry per server, per project, until the terminal ends', () => {
    const a = {};
    const b = {};
    const hit = vi.fn();
    const off = subscribeLocalServers(hit);
    addLocalServers('p', a, ['http://localhost:3000/', 'http://localhost:3000/api']);
    addLocalServers('p', a, ['http://localhost:3000/again']);
    addLocalServers('p', b, ['http://localhost:4000/']);
    expect(hit).toHaveBeenCalledTimes(2);
    expect(localServers('p')).toEqual(['http://localhost:3000/', 'http://localhost:4000/']);
    expect(localServers('p')).toBe(localServers('p'));
    expect(localServers('other')).toEqual([]);
    clearLocalServers('p', a);
    expect(localServers('p')).toEqual(['http://localhost:4000/']);
    clearLocalServers('p', b);
    off();
    expect(localServers('p')).toEqual([]);
  });
  it('shortens an address for its button', () => {
    expect(shortUrl('http://localhost:3000/')).toBe('localhost:3000');
  });
});
