// Command-bar Notion writes in main (notion:add) against a mocked Notion HTTP layer: no network, no real token, no real
// Notion workspace. Covers the request contract, the exact POST body, planner dates, and every refusal path.
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createWorkspacePolicy, openWorkspaceRoot } from '../../src/main/fs-policy';
import { createNotion, pickDateColumn, type NotionFetch } from '../../src/main/notion/notion';
import { createRedactor } from '../../src/main/redact';
import type { SecretsService } from '../../src/main/secrets';
import { createWorkspace } from '../../src/main/workspace';
import { CONTRACT } from '../../src/shared/ipc/contract';
import { makeTempDir } from '../fixtures/temp-dirs';

const TOKEN = 'secret_' + 'Zx9'.repeat(10);
const DB = '0123456789abcdef0123456789abcdef';
const DB_ID = '01234567-89ab-cdef-0123-456789abcdef';

interface Seen {
  url: string;
  method: string;
  auth: string;
  body: any;
}

function fakeNotion(opts: { properties?: Record<string, { type: string }>; failPost?: { status: number; body: unknown } } = {}) {
  const calls: Seen[] = [];
  const properties = opts.properties ?? { Name: { type: 'title' }, Done: { type: 'checkbox' }, 'Due date': { type: 'date' } };
  const reply = (status: number, body: unknown) => ({ ok: status < 400, status, headers: { get: () => null }, text: async () => JSON.stringify(body) });
  const fetch: NotionFetch = async (url, init) => {
    const c: Seen = { url, method: init.method, auth: init.headers.Authorization ?? '', body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(c);
    if (c.auth !== `Bearer ${TOKEN}`) return reply(401, { message: 'API token is invalid.' });
    const path = new URL(url).pathname.replace(/^\/v1/, '');
    if (path === '/users/me') return reply(200, { object: 'user', id: 'u', bot: { workspace_name: 'Acme' } });
    if (path === `/databases/${DB_ID}` && init.method === 'GET') return reply(200, { object: 'database', id: DB_ID, title: [{ plain_text: 'Planner' }], properties });
    if (path === '/pages' && init.method === 'POST') return opts.failPost ? reply(opts.failPost.status, opts.failPost.body) : reply(200, { object: 'page', id: 'f'.repeat(32) });
    return reply(404, { message: 'unexpected' });
  };
  return { fetch, calls };
}

function fakeSecrets() {
  const rows: { id: string; label: string; providerId: string; createdAt: number }[] = [];
  const values = new Map<string, string>();
  return {
    list: () => rows,
    store: async (r: { label: string; providerId: string; value: string }) => {
      const row = { id: String(rows.length + 1), label: r.label, providerId: r.providerId, createdAt: 0 };
      rows.push(row);
      values.set(row.id, r.value);
      return row;
    },
    remove: async () => ({ deleted: true }),
    reveal: async (id: string) => values.get(id)!,
  } as unknown as SecretsService;
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function setup(server = fakeNotion(), { connect = true, link = true } = {}) {
  const dir = makeTempDir(join(tmpdir(), 'orbyte-notion-add-'));
  dirs.push(dir);
  const ws = createWorkspace(createWorkspacePolicy(await openWorkspaceRoot(dir)));
  const notion = createNotion({ secrets: fakeSecrets(), redactor: createRedactor(), fetch: server.fetch, paceMs: 0 });
  if (connect) await notion.connect(TOKEN);
  if (connect && link) await notion.link(ws, DB);
  server.calls.length = 0;
  return { ws, notion, server };
}
const failure = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return { code: (e as { code: string }).code, message: (e as Error).message };
  }
  throw new Error('expected a rejection');
};

describe('notion:add contract', () => {
  const req = CONTRACT['notion:add'].request;
  it('accepts a title and a YYYY-MM-DD or null date, project-scoped, and nothing else', () => {
    expect(req.safeParse({ title: 'buy milk', date: null }).success).toBe(true);
    expect(req.safeParse({ title: 'buy milk', date: '2026-12-09', projectId: 'p2' }).success).toBe(true);
    expect(req.safeParse({ title: '   ', date: null }).success).toBe(false);
    expect(req.safeParse({ title: 'x'.repeat(301), date: null }).success).toBe(false);
    expect(req.safeParse({ title: 'x', date: 'today' }).success).toBe(false);
    expect(req.safeParse({ title: 'x', date: null, token: TOKEN }).success).toBe(false); // no token over this channel
    expect(req.safeParse({ title: 'x', date: null, parent: { page_id: DB } }).success).toBe(false); // no free-form target
    expect(CONTRACT['notion:add'].permission).toBe('write');
  });
});

describe('notion.add (mocked Notion HTTP)', () => {
  it('creates one unticked item in the linked database: exactly one POST /pages to api.notion.com', async () => {
    const t = await setup();
    const r = await t.notion.add(t.ws, '  buy   milk ', null);
    expect(r).toEqual({ added: true, title: 'buy milk', databaseTitle: 'Planner', dateColumn: null });
    expect(t.server.calls).toHaveLength(1);
    const c = t.server.calls[0]!;
    expect(c.method).toBe('POST');
    expect(c.url).toBe('https://api.notion.com/v1/pages');
    expect(c.body).toEqual({ parent: { database_id: DB_ID }, properties: { Name: { title: [{ text: { content: 'buy milk' } }] }, Done: { checkbox: false } } });
  });
  it('a planner item for today sets the database date column to that day', async () => {
    const t = await setup();
    const r = await t.notion.add(t.ws, 'call the bank', '2026-12-09');
    expect(r.dateColumn).toBe('Due date');
    expect(t.server.calls.map((c) => c.method)).toEqual(['GET', 'POST']);
    expect(t.server.calls[1]!.body.properties['Due date']).toEqual({ date: { start: '2026-12-09' } });
  });
  it('refuses a planner item when the database has no date column, without writing', async () => {
    const t = await setup(fakeNotion({ properties: { Name: { type: 'title' }, Done: { type: 'checkbox' } } }));
    const f = await failure(t.notion.add(t.ws, 'call the bank', '2026-12-09'));
    expect(f.code).toBe('VALIDATION');
    expect(f.message).toMatch(/no date column/);
    expect(t.server.calls.some((c) => c.method === 'POST')).toBe(false);
  });
  it('not connected, not linked, no project: refused before any request', async () => {
    const a = await setup(fakeNotion(), { connect: false });
    expect((await failure(a.notion.add(a.ws, 'x', null))).message).toMatch(/not linked/);
    const b = await setup(fakeNotion(), { connect: true, link: false });
    expect((await failure(b.notion.add(b.ws, 'x', null))).code).toBe('NOT_FOUND');
    expect((await failure(b.notion.add(null, 'x', null))).code).toBe('NO_WORKSPACE');
    expect(a.server.calls).toHaveLength(0);
    expect(b.server.calls).toHaveLength(0);
  });
  it('reports Notion errors in fixed words, never echoing the token', async () => {
    const t = await setup(fakeNotion({ failPost: { status: 403, body: { message: `no access for ${TOKEN}` } } }));
    const f = await failure(t.notion.add(t.ws, 'x', null));
    expect(f.code).toBe('PERMISSION_DENIED');
    expect(f.message).not.toContain(TOKEN);
    const u = await setup(fakeNotion({ failPost: { status: 400, body: { message: `bad ${TOKEN}` } } }));
    expect((await failure(u.notion.add(u.ws, 'x', null))).message).not.toContain(TOKEN);
  });
  it('picks the date column the Today tab uses', () => {
    expect(pickDateColumn({ Name: { type: 'title' }, Created: { type: 'date' }, Due: { type: 'date' } })).toBe('Due');
    expect(pickDateColumn({ Name: { type: 'title' }, Created: { type: 'date' } })).toBe('Created');
    expect(pickDateColumn({ Name: { type: 'title' } })).toBeNull();
  });
});
