// Tool extensions: HTTP client limits, Docker and Playwright output parsing, and read-only SQLite queries.
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { parseDockerLines, parsePlaywrightJson, querySqlite, sendHttp } from '../../src/main/dev-tools';
import { makeTempDir } from '../fixtures/temp-dirs';

describe('sendHttp', () => {
  it('sends method, headers and body and reports the response', async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const fake = (async (url: URL, init: RequestInit) => {
      seen = { url: String(url), init };
      return new Response('{"ok":true}', { status: 201, statusText: 'Created', headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    const r = await sendHttp({ method: 'POST', url: 'https://api.example.com/x', headers: [{ name: 'X-A', value: '1' }, { name: ' ', value: 'ignored' }], body: '{}' }, fake);
    expect(r).toMatchObject({ status: 201, statusText: 'Created', body: '{"ok":true}', size: 11, truncated: false });
    expect(seen!.init.method).toBe('POST');
    expect(new Headers(seen!.init.headers).get('x-a')).toBe('1');
    expect(seen!.init.body).toBe('{}');
  });
  it('refuses non-http URLs and drops a GET body', async () => {
    await expect(sendHttp({ method: 'GET', url: 'file:///etc/passwd', headers: [] })).rejects.toThrow(/http/);
    let body: unknown = 'unset';
    const fake = (async (_u: URL, init: RequestInit) => ((body = init.body), new Response(''))) as unknown as typeof fetch;
    await sendHttp({ method: 'GET', url: 'http://localhost:1/', headers: [], body: 'x' }, fake);
    expect(body).toBeUndefined();
  });
});

describe('parsers', () => {
  it('reads docker ps and images JSON lines and drops bad ids', () => {
    const ps = '{"ID":"abc123","Names":"web","Image":"nginx","State":"running","Status":"Up 2 hours"}\n{"ID":"; rm -rf /","Names":"x"}\nnot json';
    expect(parseDockerLines(ps, 'containers')).toEqual([{ id: 'abc123', name: 'web', image: 'nginx', state: 'running', status: 'Up 2 hours' }]);
    expect(parseDockerLines('{"ID":"sha256:ff","Repository":"node","Tag":"20","Size":"1GB"}', 'images')[0]).toMatchObject({ name: 'node:20', status: '1GB' });
  });
  it('flattens Playwright JSON suites with results and errors', () => {
    const json = JSON.stringify({
      suites: [{ title: 'a.spec.ts', specs: [], suites: [{ title: 'login', specs: [{ title: 'works', file: 'a.spec.ts', line: 4, tests: [{ results: [{ status: 'failed', duration: 12, error: { message: '\u001b[31mexpected 1\u001b[0m' } }] }] }] }] }],
    });
    expect(parsePlaywrightJson(`Running…\n${json}`)).toEqual([{ file: 'a.spec.ts', line: 4, title: 'login › works', status: 'failed', ms: 12, error: 'expected 1' }]);
    expect(parsePlaywrightJson('garbage')).toEqual([]);
  });
});

describe('querySqlite', () => {
  it('lists tables, runs a query and refuses writes', () => {
    const file = join(makeTempDir(join(tmpdir(), 'orbyte-sql-')), 'app.db');
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE users (id INTEGER, name TEXT, pic BLOB); INSERT INTO users VALUES (1, 'Ada', x'0102'), (2, NULL, NULL);");
    db.close();
    expect(querySqlite(file, null)).toEqual({ columns: [], rows: [], truncated: false, tables: ['users'] });
    expect(querySqlite(file, 'SELECT * FROM users ORDER BY id').rows).toEqual([[1, 'Ada', '<2 bytes>'], [2, null, null]]);
    expect(() => querySqlite(file, "INSERT INTO users VALUES (3, 'x', NULL)")).toThrow();
    expect(querySqlite(file, 'SELECT count(*) AS n FROM users').rows).toEqual([[2]]);
  });
});
