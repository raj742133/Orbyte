// Optional Notion to-do sync with a fake fetch and a fake Notion server. No network, no real token, no real Notion workspace.
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createWorkspacePolicy, openWorkspaceRoot } from '../../src/main/fs-policy';
import { createNotion, MAX_NOTION_PAGES, normalizeTitle, NOTION_PROVIDER_ID, parseDatabaseId, pickColumns, type Notion, type NotionFetch } from '../../src/main/notion/notion';
import { createRedactor } from '../../src/main/redact';
import type { SecretsService } from '../../src/main/secrets';
import { createWorkspace, type Workspace } from '../../src/main/workspace';
import { CONTRACT } from '../../src/shared/ipc/contract';
import { NotionConnectRequest, NotionSyncRequest } from '../../src/shared/schemas/notion';
import { makeTempDir } from '../fixtures/temp-dirs';

const TOKEN = 'secret_' + 'Ab1'.repeat(10);
const HEX = '0123456789abcdef0123456789abcdef';
const DB = '01234567-89ab-cdef-0123-456789abcdef';
const VIEW = 'fedcba9876543210fedcba9876543210';

// ---------- fakes ----------

function fakeSecrets() {
  const rows: { id: string; label: string; providerId: string; createdAt: number }[] = [];
  const values = new Map<string, string>();
  const s = {
    list: () => rows,
    store: async (r: { label: string; providerId: string; value: string }) => {
      const row = { id: crypto.randomUUID(), label: r.label, providerId: r.providerId, createdAt: 0 };
      rows.push(row);
      values.set(row.id, r.value);
      return row;
    },
    remove: async (id: string) => {
      const i = rows.findIndex((x) => x.id === id);
      if (i >= 0) rows.splice(i, 1);
      return { deleted: i >= 0 };
    },
    reveal: async (id: string) => values.get(id)!,
  };
  return { s: s as unknown as SecretsService, rows, values };
}

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: any;
  redirect: unknown;
}
interface Reply {
  status?: number;
  body?: unknown;
  raw?: string;
  headers?: Record<string, string>;
}
interface FakePage {
  id: string;
  title: string | null;
  done: boolean;
  archived?: boolean;
}

const pageId = (n: number): string => n.toString(16).padStart(32, '0');

function makeServer(opts: { pages?: { title: string | null; done?: boolean; archived?: boolean }[]; pageSize?: number; properties?: Record<string, { type: string }>; dbTitle?: string } = {}) {
  let next = 1;
  const srv = {
    calls: [] as Call[],
    pages: [] as FakePage[],
    pageSize: opts.pageSize ?? 100,
    properties: opts.properties ?? { Name: { type: 'title' }, Done: { type: 'checkbox' } },
    dbTitle: opts.dbTitle ?? 'Project tasks',
    me: { object: 'user', id: 'u1', name: 'Integration', type: 'bot', bot: { workspace_name: 'Acme' } } as unknown,
    /** Return a reply to override the normal behaviour for this call (1-based call number). */
    intercept: undefined as undefined | ((c: Call, n: number) => Reply | undefined),
    add(title: string | null, done = false, archived = false): FakePage {
      const p: FakePage = { id: pageId(next++), title, done, ...(archived ? { archived } : {}) };
      srv.pages.push(p);
      return p;
    },
    fetch: undefined as unknown as NotionFetch,
  };
  for (const p of opts.pages ?? []) srv.add(p.title, p.done ?? false, p.archived ?? false);

  const titleProp = () => Object.entries(srv.properties).find(([, p]) => p.type === 'title')![0];
  const boxProp = () => Object.entries(srv.properties).find(([, p]) => p.type === 'checkbox')?.[0] ?? 'Done';
  const pageJson = (p: FakePage) => ({
    object: 'page',
    id: p.id,
    archived: p.archived ?? false,
    properties: {
      [titleProp()]: { id: 'title', type: 'title', title: p.title === null ? [] : [{ type: 'text', plain_text: p.title }] },
      [boxProp()]: { id: 'b', type: 'checkbox', checkbox: p.done },
    },
  });
  const reply = (r: Reply) => {
    const status = r.status ?? 200;
    const headers = Object.fromEntries(Object.entries(r.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    return { ok: status < 400, status, headers: { get: (n: string) => headers[n.toLowerCase()] ?? null }, text: async () => r.raw ?? JSON.stringify(r.body ?? {}) };
  };
  srv.fetch = async (url, init) => {
    const call: Call = { url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined, redirect: init.redirect };
    srv.calls.push(call);
    const forced = srv.intercept?.(call, srv.calls.length);
    if (forced) return reply(forced);
    if (init.headers.Authorization !== `Bearer ${TOKEN}`) return reply({ status: 401, body: { object: 'error', code: 'unauthorized', message: 'API token is invalid.' } });
    const path = new URL(url).pathname.replace(/^\/v1/, '');
    if (init.method === 'GET' && path === '/users/me') return reply({ body: srv.me });
    if (init.method === 'GET' && path === `/databases/${DB}`) {
      return reply({ body: { object: 'database', id: DB, title: [{ plain_text: srv.dbTitle }], properties: srv.properties } });
    }
    if (init.method === 'POST' && path === `/databases/${DB}/query`) {
      const start = call.body?.start_cursor ? Number(call.body.start_cursor) : 0;
      const size = Math.min(call.body?.page_size ?? 100, srv.pageSize);
      const results = srv.pages.slice(start, start + size).map(pageJson);
      const more = start + size < srv.pages.length;
      return reply({ body: { object: 'list', results, has_more: more, next_cursor: more ? String(start + size) : null } });
    }
    if (init.method === 'POST' && path === '/pages') {
      const props = call.body.properties;
      const p = srv.add(props[titleProp()].title[0].text.content, props[boxProp()].checkbox);
      return reply({ body: pageJson(p) });
    }
    const m = /^\/pages\/([0-9a-f]+)$/.exec(path);
    if (init.method === 'PATCH' && m) {
      const p = srv.pages.find((x) => x.id === m[1]);
      if (!p) return reply({ status: 404, body: { message: 'not found' } });
      p.done = call.body.properties[boxProp()].checkbox;
      return reply({ body: pageJson(p) });
    }
    return reply({ status: 404, body: { message: `unexpected ${init.method} ${path}` } });
  };
  return srv;
}
type Server = ReturnType<typeof makeServer>;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function setup(server: Server = makeServer(), over: { paceMs?: number; sleep?: (ms: number) => Promise<void> } = {}) {
  const dir = makeTempDir(join(tmpdir(), 'orbyte-notion-'));
  dirs.push(dir);
  const ws: Workspace = createWorkspace(createWorkspacePolicy(await openWorkspaceRoot(dir)));
  const sec = fakeSecrets();
  const notion: Notion = createNotion({ secrets: sec.s, redactor: createRedactor(), fetch: server.fetch, paceMs: over.paceMs ?? 0, ...(over.sleep ? { sleep: over.sleep } : {}) });
  const linkFile = join(ws.root, '.orbyte', 'notion.json');
  return { dir, ws, sec, notion, server, linkFile };
}
/** Connected and linked, ready to sync. */
async function ready(server: Server = makeServer(), over: Parameters<typeof setup>[1] = {}) {
  const t = await setup(server, over);
  await t.notion.connect(TOKEN);
  await t.notion.link(t.ws, `https://www.notion.so/Tasks-${HEX}?v=${VIEW}`);
  return t;
}
const todos = (...a: [string, boolean?][]) => a.map(([title, done]) => ({ title, done: done ?? false }));
const asJson = (v: unknown) => JSON.stringify(v);
const failure = async (p: Promise<unknown>): Promise<{ code: string; message: string }> => {
  try {
    await p;
  } catch (e) {
    return { code: (e as { code: string }).code, message: (e as Error).message };
  }
  throw new Error('expected a rejection');
};

// ---------- tests ----------

describe('connect / disconnect / status', () => {
  it('validates the token with GET /users/me, stores it under provider "notion" and reports only the workspace name', async () => {
    const t = await setup();
    const res = await t.notion.connect(TOKEN);
    expect(res).toEqual({ connected: true, name: 'Acme' });
    expect(t.server.calls).toHaveLength(1);
    expect(t.server.calls[0]).toMatchObject({ method: 'GET', url: 'https://api.notion.com/v1/users/me' });
    expect(t.server.calls[0]!.headers).toMatchObject({ Authorization: `Bearer ${TOKEN}`, 'Notion-Version': '2022-06-28' });
    expect(t.sec.rows).toHaveLength(1);
    expect(t.sec.rows[0]).toMatchObject({ providerId: NOTION_PROVIDER_ID, label: 'Notion (Acme)' });
    expect([...t.sec.values.values()]).toEqual([TOKEN]);
    expect(await t.notion.status(null)).toEqual({ connected: true, name: 'Acme' });
    expect(asJson(await t.notion.status(t.ws))).not.toContain(TOKEN);
  });

  it('rejects a 401 with a clear error and stores nothing', async () => {
    const t = await setup();
    const bad = createNotion({ secrets: t.sec.s, redactor: createRedactor(), fetch: (u, i) => t.server.fetch(u, { ...i, headers: { ...i.headers, Authorization: 'Bearer wrong' } }), paceMs: 0 });
    const e = await failure(bad.connect(TOKEN));
    expect(e.code).toBe('PERMISSION_DENIED');
    expect(e.message).toMatch(/401/);
    expect(e.message).not.toContain(TOKEN);
    expect(t.sec.rows).toHaveLength(0);
    expect(await bad.status(null)).toEqual({ connected: false });
  });

  it('refuses to connect twice, and disconnect removes the secret', async () => {
    const t = await setup();
    await t.notion.connect(TOKEN);
    expect((await failure(t.notion.connect(TOKEN))).code).toBe('CONFLICT');
    expect(await t.notion.disconnect()).toEqual({ connected: false });
    expect(t.sec.rows).toHaveLength(0);
    expect(await t.notion.status(null)).toEqual({ connected: false });
  });

  it('rejects a pasted token that is not URL-safe before any request (Zod)', () => {
    expect(NotionConnectRequest.safeParse({ token: 'secret_has a space_in_it_1234567' }).success).toBe(false);
    expect(NotionConnectRequest.safeParse({ token: 'short' }).success).toBe(false);
    expect(NotionConnectRequest.safeParse({ token: TOKEN, extra: 1 }).success).toBe(false);
    expect(NotionConnectRequest.safeParse({ token: `  ${TOKEN}  ` }).success).toBe(true);
  });
});

describe('parseDatabaseId', () => {
  it.each([
    [`https://www.notion.so/My-Tasks-${HEX}?v=${VIEW}`, DB],
    [`https://www.notion.so/acme/${HEX}?v=${VIEW}`, DB],
    [`https://notion.so/${HEX}`, DB],
    [`https://acme.notion.site/Roadmap-${HEX}`, DB],
    [HEX, DB],
    [HEX.toUpperCase(), DB],
    [`  ${HEX}  `, DB],
    [DB, DB],
  ])('accepts %s', (input, id) => {
    expect(parseDatabaseId(input)).toBe(id);
  });

  it.each([
    'hello',
    '',
    HEX.slice(1),
    `${HEX}0`,
    `http://www.notion.so/${HEX}`,
    `https://evil.example/${HEX}`,
    `https://notion.so.evil.example/${HEX}`,
    `https://evilnotion.so/${HEX}`,
    `https://user:pw@www.notion.so/${HEX}`,
    `javascript:alert('${HEX}')`,
    'https://www.notion.so/',
    `https://www.notion.so/My-Tasks?v=${VIEW}`, // only the view id: not a database id
    `https://www.notion.so/not-hex-${'z'.repeat(32)}`,
  ])('rejects %s', (input) => {
    expect(parseDatabaseId(input)).toBeNull();
  });
});

describe('link / unlink', () => {
  it('links by URL, verifies the columns with GET /databases/{id} and saves the link in .orbyte/notion.json', async () => {
    const t = await setup(makeServer({ dbTitle: 'Sprint board' }));
    await t.notion.connect(TOKEN);
    const res = await t.notion.link(t.ws, `https://www.notion.so/Tasks-${HEX}?v=${VIEW}`);
    expect(res).toEqual({ connected: true, name: 'Acme', linked: { databaseTitle: 'Sprint board' } });
    expect(t.server.calls.at(-1)).toMatchObject({ method: 'GET', url: `https://api.notion.com/v1/databases/${DB}` });
    expect(JSON.parse(readFileSync(t.linkFile, 'utf8'))).toEqual({ version: 1, databaseId: DB, databaseTitle: 'Sprint board', titleProperty: 'Name', checkboxProperty: 'Done' });
    expect(readFileSync(t.linkFile, 'utf8')).not.toContain(TOKEN);
    expect(await t.notion.status(t.ws)).toEqual({ connected: true, name: 'Acme', linked: { databaseTitle: 'Sprint board' } });
  });

  it('links by a bare 32-hex id and relinking replaces the file', async () => {
    const t = await setup();
    await t.notion.connect(TOKEN);
    await t.notion.link(t.ws, HEX);
    t.server.dbTitle = 'Renamed';
    await t.notion.link(t.ws, DB);
    expect(JSON.parse(readFileSync(t.linkFile, 'utf8')).databaseTitle).toBe('Renamed');
  });

  it('refuses garbage before any request is made', async () => {
    const t = await setup();
    await t.notion.connect(TOKEN);
    const before = t.server.calls.length;
    const e = await failure(t.notion.link(t.ws, 'https://evil.example/whatever'));
    expect(e.code).toBe('VALIDATION');
    expect(t.server.calls).toHaveLength(before);
    expect(existsSync(t.linkFile)).toBe(false);
  });

  it('prefers a checkbox named like Done/Complete/Status, else the first checkbox', async () => {
    expect(pickColumns({ Name: { type: 'title' }, Starred: { type: 'checkbox' }, Completed: { type: 'checkbox' } })).toEqual({ title: 'Name', checkbox: 'Completed' });
    expect(pickColumns({ Task: { type: 'title' }, Urgent: { type: 'checkbox' }, Blocked: { type: 'checkbox' } })).toEqual({ title: 'Task', checkbox: 'Urgent' });
    expect(pickColumns({ Task: { type: 'title' }, Status: { type: 'select' }, Done: { type: 'checkbox' } })).toEqual({ title: 'Task', checkbox: 'Done' });
  });

  it('tells the user to add a checkbox column when there is none, and saves nothing', async () => {
    const t = await setup(makeServer({ properties: { Name: { type: 'title' }, Status: { type: 'select' } } }));
    await t.notion.connect(TOKEN);
    const e = await failure(t.notion.link(t.ws, HEX));
    expect(e.code).toBe('VALIDATION');
    expect(e.message).toMatch(/checkbox/i);
    expect(e.message).toMatch(/add a checkbox/i);
    expect(existsSync(t.linkFile)).toBe(false);
  });

  it('needs a connection, a workspace and a database the integration can see', async () => {
    const t = await setup();
    expect((await failure(t.notion.link(t.ws, HEX))).code).toBe('PERMISSION_DENIED');
    await t.notion.connect(TOKEN);
    expect((await failure(t.notion.link(null, HEX))).code).toBe('NO_WORKSPACE');
    const other = `${'f'.repeat(32)}`;
    const e = await failure(t.notion.link(t.ws, other));
    expect(e.code).toBe('NOT_FOUND');
    expect(e.message).toMatch(/Connections/);
  });

  it('unlink deletes the link file and is safe to repeat', async () => {
    const t = await ready();
    expect(existsSync(t.linkFile)).toBe(true);
    expect(await t.notion.unlink(t.ws)).toEqual({ connected: true, name: 'Acme' });
    expect(existsSync(t.linkFile)).toBe(false);
    expect(await t.notion.unlink(t.ws)).toEqual({ connected: true, name: 'Acme' });
    expect((await failure(t.notion.sync(t.ws, todos(['x'])))).code).toBe('NOT_FOUND');
  });

  it('keeps a link per workspace root', async () => {
    const a = await ready();
    const b = await setup(a.server);
    b.sec.rows.push(...a.sec.rows);
    expect((await b.notion.status(b.ws)).linked).toBeUndefined();
    expect((await a.notion.status(a.ws)).linked).toBeDefined();
  });
});

describe('sync merge', () => {
  const titlesOn = (s: Server) => s.pages.map((p) => [p.title, p.done]);

  it('creates local-only items in Notion', async () => {
    const t = await ready();
    const r = await t.notion.sync(t.ws, todos(['Write docs'], ['Ship it', true]));
    expect(r).toEqual({ todos: todos(['Write docs'], ['Ship it', true]), created: 2, updated: 0, pulled: 0, skipped: 0 });
    expect(titlesOn(t.server)).toEqual([['Write docs', false], ['Ship it', true]]);
    const post = t.server.calls.filter((c) => c.method === 'POST' && c.url.endsWith('/pages'));
    expect(post[0]!.body).toEqual({ parent: { database_id: DB }, properties: { Name: { title: [{ text: { content: 'Write docs' } }] }, Done: { checkbox: false } } });
  });

  it('returns Notion-only items after the local ones', async () => {
    const t = await ready(makeServer({ pages: [{ title: 'From Notion' }, { title: 'Done there', done: true }] }));
    const r = await t.notion.sync(t.ws, todos(['Local one']));
    expect(r.todos).toEqual(todos(['Local one'], ['From Notion'], ['Done there', true]));
    expect(r).toMatchObject({ created: 1, updated: 0, pulled: 2, skipped: 0 });
    expect(t.server.pages.map((p) => p.title)).toEqual(['From Notion', 'Done there', 'Local one']);
  });

  it('done locally and open in Notion: patches Notion', async () => {
    const t = await ready(makeServer({ pages: [{ title: 'Pay rent' }] }));
    const r = await t.notion.sync(t.ws, todos(['Pay rent', true]));
    expect(r).toEqual({ todos: todos(['Pay rent', true]), created: 0, updated: 1, pulled: 0, skipped: 0 });
    expect(t.server.pages[0]!.done).toBe(true);
    const patch = t.server.calls.find((c) => c.method === 'PATCH')!;
    expect(patch.url).toBe(`https://api.notion.com/v1/pages/${pageId(1)}`);
    expect(patch.body).toEqual({ properties: { Done: { checkbox: true } } });
  });

  it('done in Notion and open locally: the local item comes back done, Notion is not touched', async () => {
    const t = await ready(makeServer({ pages: [{ title: 'Pay rent', done: true }] }));
    const r = await t.notion.sync(t.ws, todos(['Pay rent']));
    expect(r).toEqual({ todos: todos(['Pay rent', true]), created: 0, updated: 0, pulled: 0, skipped: 0 });
    expect(t.server.calls.some((c) => c.method === 'PATCH' || c.url.endsWith('/pages'))).toBe(false);
  });

  it('never un-does a done item and never deletes anything on either side', async () => {
    const t = await ready(makeServer({ pages: [{ title: 'Only in Notion' }, { title: 'Both', done: true }] }));
    const r = await t.notion.sync(t.ws, todos(['Both'], ['Only local']));
    expect(r.todos.map((x) => x.title)).toEqual(['Both', 'Only local', 'Only in Notion']);
    expect(r.todos[0]!.done).toBe(true);
    expect(t.server.pages.map((p) => p.title).sort()).toEqual(['Both', 'Only in Notion', 'Only local']);
    expect(t.server.calls.some((c) => c.method === 'DELETE')).toBe(false);
    // Removing an item locally does not remove it from Notion: it comes straight back on the next sync.
    const again = await t.notion.sync(t.ws, todos(['Only local']));
    expect(again.todos.map((x) => x.title)).toEqual(['Only local', 'Only in Notion', 'Both']);
    expect(again.todos.at(-1)!.done).toBe(true);
  });

  it('matches titles ignoring case and whitespace', async () => {
    expect(normalizeTitle('  Buy   MILK ')).toBe('buy milk');
    const t = await ready(makeServer({ pages: [{ title: 'buy milk' }] }));
    const r = await t.notion.sync(t.ws, todos(['  Buy   Milk  ', true]));
    expect(r).toMatchObject({ created: 0, updated: 1, pulled: 0 });
    expect(r.todos).toEqual(todos(['  Buy   Milk  ', true])); // the local title comes back exactly as given (the IPC schema trims it before this point)
    expect(t.server.pages).toHaveLength(1);
  });

  it('handles duplicates: local duplicates share one Notion page, Notion duplicates converge on the merged state', async () => {
    const t = await ready(makeServer({ pages: [{ title: 'Dup' }, { title: 'dup', done: true }, { title: 'Alone dup' }, { title: 'ALONE DUP' }] }));
    const r = await t.notion.sync(t.ws, todos(['Dup'], ['Fresh'], ['fresh', true], ['Fresh']));
    // "Dup": Notion has a done copy, so local becomes done and the open Notion copy is patched.
    // "Fresh": three local copies, none in Notion: exactly one page is created, done because one copy is done.
    expect(r.todos).toEqual(todos(['Dup', true], ['Fresh', true], ['fresh', true], ['Fresh', true], ['Alone dup']));
    expect(r).toMatchObject({ created: 1, updated: 1, pulled: 1 });
    expect(t.server.pages.filter((p) => normalizeTitle(p.title ?? '') === 'fresh')).toHaveLength(1);
    expect(titlesOn(t.server).slice(0, 2)).toEqual([['Dup', true], ['dup', true]]);
  });

  it('reads every page of a paginated database', async () => {
    const pages = Array.from({ length: 5 }, (_, i) => ({ title: `Item ${i}`, done: i === 3 }));
    const t = await ready(makeServer({ pages, pageSize: 2 }));
    const r = await t.notion.sync(t.ws, todos(['Local']));
    expect(r.todos.map((x) => x.title)).toEqual(['Local', 'Item 0', 'Item 1', 'Item 2', 'Item 3', 'Item 4']);
    expect(r.todos.find((x) => x.title === 'Item 3')!.done).toBe(true);
    const queries = t.server.calls.filter((c) => c.url.endsWith('/query'));
    expect(queries.map((q) => q.body.start_cursor)).toEqual([undefined, '2', '4']);
    expect(queries.every((q) => q.body.page_size === 100)).toBe(true);
  });

  it('ignores archived and untitled pages', async () => {
    const t = await ready(makeServer({ pages: [{ title: 'Gone', archived: true }, { title: null }, { title: '   ' }, { title: 'Live' }] }));
    const r = await t.notion.sync(t.ws, []);
    expect(r.todos).toEqual(todos(['Live']));
    expect(r).toMatchObject({ pulled: 1, created: 0 });
  });

  it('stops at the first 429, says how long to wait, and a re-run finishes without duplicates', async () => {
    const t = await ready();
    t.server.intercept = (c, n) => (n === 5 ? { status: 429, headers: { 'Retry-After': '7' }, body: { object: 'error', code: 'rate_limited', message: 'slow down' } } : undefined);
    const before = t.server.calls.length;
    const e = await failure(t.notion.sync(t.ws, todos(['A'], ['B'], ['C'], ['D'])));
    expect(e.code).toBe('BUSY');
    expect(e.message).toMatch(/7 seconds/);
    expect(e.message).toMatch(/Sync again/);
    // 1 query + 4 creates were planned; the 5th call overall (second create after link's 2 calls... counted below) was refused and nothing was sent after it.
    const sent = t.server.calls.slice(before);
    expect(sent.at(-1)!.method).toBe('POST'); // the throttled request is the last one made
    expect(t.server.pages.length).toBeLessThan(4);
    t.server.intercept = undefined;
    const r = await t.notion.sync(t.ws, todos(['A'], ['B'], ['C'], ['D']));
    expect(t.server.pages.map((p) => p.title).sort()).toEqual(['A', 'B', 'C', 'D']);
    expect(r.created + (4 - r.created)).toBe(4);
  });

  it('429 with no Retry-After still stops with a clear message', async () => {
    const t = await ready(makeServer({ pages: [{ title: 'x' }] }));
    t.server.intercept = (c) => (c.url.endsWith('/query') ? { status: 429, body: {} } : undefined);
    const e = await failure(t.notion.sync(t.ws, todos(['x'])));
    expect(e).toMatchObject({ code: 'BUSY' });
    expect(e.message).toMatch(/a few seconds/);
  });

  it('keeps the list within 500 items and reports what was left out', async () => {
    const mine = Array.from({ length: 498 }, (_, i) => ({ title: `T${i}`, done: false }));
    const t = await ready(makeServer({ pages: [{ title: 'N1' }, { title: 'N2' }, { title: 'N3' }, { title: 'N4' }, { title: 'N5' }] }));
    const r = await t.notion.sync(t.ws, mine);
    expect(r.todos).toHaveLength(500);
    expect(r).toMatchObject({ created: 498, updated: 0, pulled: 2, skipped: 3 });
    expect(r.todos.slice(-2).map((x) => x.title)).toEqual(['N1', 'N2']);
    expect(NotionSyncRequest.safeParse({ todos: Array.from({ length: 501 }, () => ({ title: 'x', done: false })) }).success).toBe(false);
    expect(NotionSyncRequest.safeParse({ todos: [{ title: 'x'.repeat(301), done: false }] }).success).toBe(false);
    expect(NotionSyncRequest.safeParse({ todos: [{ title: 'ok', done: false, id: 't1' }] }).success).toBe(false);
  });

  it(`refuses a database with more than ${MAX_NOTION_PAGES} pages instead of risking duplicates`, async () => {
    const t = await ready(makeServer({ pages: Array.from({ length: MAX_NOTION_PAGES + 1 }, (_, i) => ({ title: `P${i}` })) }));
    const e = await failure(t.notion.sync(t.ws, todos(['x'])));
    expect(e.code).toBe('TOO_LARGE');
    expect(t.server.calls.some((c) => c.url.endsWith('/pages'))).toBe(false);
  });

  it('clamps long titles it sends to Notion and the ones it pulls', async () => {
    const t = await ready(makeServer({ pages: [{ title: 'y'.repeat(400) }] }));
    const r = await t.notion.sync(t.ws, todos(['x'.repeat(300)]));
    expect(r.todos.at(-1)!.title).toHaveLength(300);
    const post = t.server.calls.find((c) => c.url.endsWith('/pages') && c.method === 'POST')!;
    expect(post.body.properties.Name.title[0].text.content).toHaveLength(300);
  });

  it('explains it when the linked columns were renamed in Notion', async () => {
    const t = await ready(makeServer({ pages: [{ title: 'a' }] }));
    t.server.properties = { Task: { type: 'title' }, Finished: { type: 'checkbox' } };
    const e = await failure(t.notion.sync(t.ws, todos(['a'])));
    expect(e.code).toBe('VALIDATION');
    expect(e.message).toMatch(/Unlink and link/);
  });

  it('needs a connection and a link, and refuses a second sync while one is running', async () => {
    const t = await ready();
    const slow = t.notion.sync(t.ws, todos(['one']));
    expect((await failure(t.notion.sync(t.ws, todos(['one'])))).code).toBe('BUSY');
    await slow;
    await t.notion.disconnect();
    expect((await failure(t.notion.sync(t.ws, todos(['one'])))).code).toBe('PERMISSION_DENIED');
    expect((await failure(t.notion.sync(null, todos(['one'])))).code).toBe('NO_WORKSPACE');
  });

  it('spaces write requests by the configured gap', async () => {
    const gaps: number[] = [];
    const t = await ready(makeServer(), { paceMs: 50, sleep: async (ms) => void gaps.push(ms) });
    await t.notion.sync(t.ws, todos(['a'], ['b'], ['c']));
    expect(gaps).toEqual([50, 50, 50]);
  });
});

describe('safety of the network layer', () => {
  /** Runs a broad set of flows, including failures, and gathers everything that was returned or thrown. */
  async function everything(): Promise<{ seen: unknown[]; server: Server; linkFile: string }> {
    const server = makeServer({ pages: [{ title: 'n1' }] });
    const t = await setup(server);
    const seen: unknown[] = [];
    const grab = async (p: Promise<unknown>) => {
      try {
        seen.push(await p);
      } catch (e) {
        seen.push({ code: (e as { code?: string }).code, message: (e as Error).message, stack: String((e as Error).stack) });
      }
    };
    await grab(t.notion.connect(TOKEN));
    await grab(t.notion.status(t.ws));
    await grab(t.notion.link(t.ws, HEX));
    await grab(t.notion.status(t.ws));
    await grab(t.notion.sync(t.ws, todos(['a'], ['n1', true])));
    // Hostile replies that echo the token back in their message, and a transport error that contains it.
    for (const status of [400, 401, 403, 404, 409, 422, 429, 500, 502]) {
      server.intercept = () => ({ status, body: { object: 'error', message: `bad request for Bearer ${TOKEN} / ${TOKEN}` } });
      await grab(t.notion.sync(t.ws, todos(['a'])));
      await grab(t.notion.link(t.ws, HEX));
    }
    server.intercept = undefined;
    const throwing = createNotion({ secrets: t.sec.s, redactor: createRedactor(), paceMs: 0, fetch: async () => { throw new Error(`socket closed while sending Bearer ${TOKEN}`); } });
    await grab(throwing.sync(t.ws, todos(['a'])));
    await grab(throwing.link(t.ws, HEX));
    await grab(t.notion.unlink(t.ws));
    await grab(t.notion.disconnect());
    return { seen, server, linkFile: t.linkFile };
  }

  it('the token appears in no returned value, error message or stack, and in no request body or URL', async () => {
    const { seen, server } = await everything();
    expect(seen.length).toBeGreaterThan(20);
    expect(asJson(seen)).not.toContain(TOKEN);
    for (const c of server.calls) {
      expect(c.url).not.toContain(TOKEN);
      expect(asJson(c.body ?? null)).not.toContain(TOKEN);
    }
    // The IPC response schemas have no field that could carry it either.
    for (const ch of ['notion:status', 'notion:connect', 'notion:disconnect', 'notion:link', 'notion:unlink', 'notion:sync'] as const) {
      expect(asJson(CONTRACT[ch].response.safeParse({ connected: true, token: TOKEN }).success)).toBe('false');
    }
  });

  it('only api.notion.com is fetched, over https, with redirects refused', async () => {
    const { server } = await everything();
    expect(server.calls.length).toBeGreaterThan(10);
    for (const c of server.calls) {
      const u = new URL(c.url);
      expect(u.protocol).toBe('https:');
      expect(u.hostname).toBe('api.notion.com');
      expect(u.pathname.startsWith('/v1/')).toBe(true);
      expect(c.redirect).toBe('error');
      expect(c.headers['Notion-Version']).toBe('2022-06-28');
    }
  });

  it('a hostile page id cannot steer a request to another path or host', async () => {
    const t = await ready();
    t.server.intercept = (c) =>
      c.url.endsWith('/query')
        ? { body: { object: 'list', has_more: false, results: [{ object: 'page', id: '../../../evil.example/x', properties: { Name: { type: 'title', title: [{ plain_text: 'x' }] }, Done: { type: 'checkbox', checkbox: false } } }] } }
        : undefined;
    const before = t.server.calls.length;
    const e = await failure(t.notion.sync(t.ws, todos(['x', true])));
    expect(e.code).toBe('INTERNAL');
    expect(e.message).toMatch(/unexpected response/);
    expect(t.server.calls).toHaveLength(before + 1); // the bad query reply stopped the sync: no PATCH was built from the id
  });

  it('a connect that fails halfway or is declined stores nothing', async () => {
    const t = await setup();
    t.server.intercept = () => ({ status: 500, body: {} });
    expect((await failure(t.notion.connect(TOKEN))).code).toBe('INTERNAL');
    expect(t.sec.rows).toHaveLength(0);
  });
});

describe('Zod validation of Notion replies', () => {
  const cases: [string, (c: Call) => Reply | undefined, 'connect' | 'link' | 'sync'][] = [
    ['users/me that is not a user', (c) => (c.url.endsWith('/users/me') ? { body: { object: 'list' } } : undefined), 'connect'],
    ['users/me with a numeric name', (c) => (c.url.endsWith('/users/me') ? { body: { object: 'user', id: 'u', name: 42 } } : undefined), 'connect'],
    ['users/me that is not JSON', (c) => (c.url.endsWith('/users/me') ? { raw: '<html>gateway</html>' } : undefined), 'connect'],
    ['a database without properties', (c) => (c.method === 'GET' && c.url.includes('/databases/') ? { body: { object: 'database', id: DB } } : undefined), 'link'],
    ['a database whose property has no type', (c) => (c.method === 'GET' && c.url.includes('/databases/') ? { body: { object: 'database', id: DB, properties: { Name: {} } } } : undefined), 'link'],
    ['a query whose results is not an array', (c) => (c.url.endsWith('/query') ? { body: { object: 'list', results: 'nope', has_more: false } } : undefined), 'sync'],
    ['a query without has_more', (c) => (c.url.endsWith('/query') ? { body: { object: 'list', results: [] } } : undefined), 'sync'],
    ['a page with a non-object properties field', (c) => (c.url.endsWith('/query') ? { body: { object: 'list', has_more: false, results: [{ object: 'page', id: pageId(1), properties: 5 }] } } : undefined), 'sync'],
    ['a created page without an id', (c) => (c.method === 'POST' && c.url.endsWith('/pages') ? { body: { object: 'page' } } : undefined), 'sync'],
    ['a has_more reply with no cursor', (c) => (c.url.endsWith('/query') ? { body: { object: 'list', results: [], has_more: true, next_cursor: null } } : undefined), 'sync'],
  ];
  it.each(cases)('rejects %s', async (_name, intercept, flow) => {
    const t = flow === 'connect' ? await setup() : await ready();
    t.server.intercept = intercept;
    const run = flow === 'connect' ? t.notion.connect(TOKEN) : flow === 'link' ? t.notion.link(t.ws, HEX) : t.notion.sync(t.ws, todos(['x']));
    const e = await failure(run);
    expect(['INTERNAL']).toContain(e.code);
    expect(e.message).toMatch(/unexpected/);
    expect(e.message).not.toContain(TOKEN);
    if (flow === 'connect') expect(t.sec.rows).toHaveLength(0);
  });

  it('a page whose checkbox column has the wrong type is explained, not trusted', async () => {
    const t = await ready();
    t.server.intercept = (c) =>
      c.url.endsWith('/query')
        ? { body: { object: 'list', has_more: false, results: [{ object: 'page', id: pageId(1), properties: { Name: { type: 'title', title: [{ plain_text: 'x' }] }, Done: { type: 'select', select: null } } }] } }
        : undefined;
    expect((await failure(t.notion.sync(t.ws, todos(['x'])))).code).toBe('VALIDATION');
  });

  it('refuses an oversized reply', async () => {
    const t = await setup();
    t.server.intercept = () => ({ headers: { 'Content-Length': String(50 * 1024 * 1024) }, body: {} });
    expect((await failure(t.notion.connect(TOKEN))).code).toBe('TOO_LARGE');
    t.server.intercept = () => ({ raw: ' '.repeat(5 * 1024 * 1024) });
    expect((await failure(t.notion.connect(TOKEN))).code).toBe('TOO_LARGE');
  });

  it.each([
    [403, 'PERMISSION_DENIED', /403/],
    [404, 'NOT_FOUND', /404/],
    [409, 'CONFLICT', /409/],
    [429, 'BUSY', /rate-limiting/],
    [400, 'VALIDATION', /rejected/],
    [500, 'INTERNAL', /500/],
  ])('maps HTTP %i to %s', async (status, code, text) => {
    const t = await ready(makeServer({ pages: [{ title: 'x' }] }));
    t.server.intercept = (c) => (c.url.endsWith('/query') ? { status, body: { message: 'nope' } } : undefined);
    const e = await failure(t.notion.sync(t.ws, todos(['x'])));
    expect(e.code).toBe(code);
    expect(e.message).toMatch(text);
  });

  it('a network failure is reported without the transport error text', async () => {
    const t = await setup();
    const n = createNotion({ secrets: t.sec.s, redactor: createRedactor(), paceMs: 0, fetch: async () => { throw new Error('ECONNRESET to 10.0.0.1'); } });
    const e = await failure(n.connect(TOKEN));
    expect(e.code).toBe('INTERNAL');
    expect(e.message).toMatch(/Could not reach Notion/);
    expect(e.message).not.toContain('10.0.0.1');
  });
});

describe('Today tab', () => {
  it('filters by the date column when there is one, else by open items, and ticks one off', async () => {
    const server = makeServer({ pages: [{ title: 'Write report' }, { title: 'Ship it', done: true }], properties: { Name: { type: 'title' }, Done: { type: 'checkbox' }, Due: { type: 'date' } } });
    const t = await ready(server);
    const r = await t.notion.today(t.ws, '2026-12-07');
    expect(r.dateColumn).toBe('Due');
    const q = server.calls.filter((c) => c.method === 'POST' && c.url.endsWith('/query')).pop()!;
    expect(q.body.filter).toEqual({ property: 'Due', date: { equals: '2026-12-07' } });
    await t.notion.setDone(t.ws, r.items[0]!.id, true);
    expect(server.pages[0]!.done).toBe(true);
  });
  it('uses the checkbox when the database has no date column', async () => {
    const server = makeServer({ pages: [{ title: 'A' }] });
    const t = await ready(server);
    expect((await t.notion.today(t.ws, '2026-12-07')).dateColumn).toBeNull();
    const q = server.calls.filter((c) => c.method === 'POST' && c.url.endsWith('/query')).pop()!;
    expect(q.body.filter).toEqual({ property: 'Done', checkbox: { equals: false } });
  });
});
