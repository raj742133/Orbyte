// Optional, opt-in Notion sync for the per-project to-do list (round 3, T11).
//
// Trust model (CLAUDE.md rules 5, 7, 14):
//  - The integration token is stored through the secrets service (provider id "notion") and revealed only here, in main.
//    It is never returned over IPC, and every message that leaves this module is built from fixed text.
//  - The only host ever contacted is https://api.notion.com/v1 (the base URL is a constant, every id interpolated into a
//    path is validated first, and requests use `redirect: 'error'` so a redirect can never move the token to another host).
//  - Every response is untrusted: it is size-capped and validated with Zod before any field is used.
//  - Nothing is ever deleted, on either side. Sync only adds items and moves a checkbox towards "done" (see sync()).
import { lstat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { NOTION_MAX_TITLE, NOTION_MAX_TODOS, type NotionAdded, type NotionStatus, type NotionSyncResult, type NotionTodo } from '../../shared/schemas/notion';
import { AppError } from '../errors';
import type { Redactor } from '../redact';
import type { SecretsService } from '../secrets';
import type { Workspace } from '../workspace';

export const NOTION_PROVIDER_ID = 'notion';
export const NOTION_API = 'https://api.notion.com/v1';
export const NOTION_VERSION = '2022-06-28';
export const LINK_PATH = '.orbyte/notion.json';
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
/** More pages than this in one database and sync refuses: it could no longer tell "only local" from "not read yet". */
export const MAX_NOTION_PAGES = 500;
const MAX_QUERY_REQUESTS = 20;
const DEFAULT_PACE_MS = 350; // Notion allows about 3 requests a second on average

export type NotionFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal; redirect: 'error' },
) => Promise<{ ok: boolean; status: number; headers: { get(name: string): string | null }; text(): Promise<string> }>;

export interface NotionDeps {
  secrets: Pick<SecretsService, 'list' | 'store' | 'remove' | 'reveal'>;
  redactor: Redactor;
  fetch: NotionFetch;
  /** Gap between consecutive write requests; tests pass 0. */
  paceMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface Notion {
  status(ws: Workspace | null): Promise<NotionStatus>;
  connect(token: string): Promise<NotionStatus>;
  disconnect(): Promise<NotionStatus>;
  link(ws: Workspace | null, database: string): Promise<NotionStatus>;
  unlink(ws: Workspace | null): Promise<NotionStatus>;
  sync(ws: Workspace | null, todos: NotionTodo[]): Promise<NotionSyncResult>;
  today(ws: Workspace | null, date: string): Promise<{ dateColumn: string | null; items: { id: string; title: string; done: boolean }[] }>;
  setDone(ws: Workspace | null, id: string, done: boolean): Promise<{ saved: boolean }>;
  add(ws: Workspace | null, title: string, date: string | null): Promise<NotionAdded>;
}

// ---- response schemas: Notion adds fields over time, so unknown keys are tolerated; the ones we use are checked ----

const NotionId = z.string().regex(/^[0-9a-fA-F-]{32,36}$/);
const RichText = z.array(z.object({ plain_text: z.string() }).passthrough());
const MeResponse = z
  .object({
    object: z.literal('user'),
    id: z.string(),
    name: z.string().nullish(),
    bot: z.object({ workspace_name: z.string().nullish() }).passthrough().nullish(),
  })
  .passthrough();
const DatabaseResponse = z
  .object({
    object: z.literal('database'),
    id: z.string(),
    title: RichText.optional(),
    properties: z.record(z.string(), z.object({ type: z.string() }).passthrough()),
  })
  .passthrough();
const PageResponse = z
  .object({
    object: z.literal('page'),
    id: NotionId,
    archived: z.boolean().optional(),
    in_trash: z.boolean().optional(),
    properties: z.record(z.string(), z.unknown()),
  })
  .passthrough();
const QueryResponse = z
  .object({
    object: z.literal('list'),
    results: z.array(PageResponse).max(100),
    has_more: z.boolean(),
    next_cursor: z.string().nullish(),
  })
  .passthrough();
const WrittenPage = z.object({ object: z.literal('page'), id: NotionId }).passthrough();
const TitleProp = z.object({ type: z.literal('title'), title: RichText }).passthrough();
const CheckboxProp = z.object({ type: z.literal('checkbox'), checkbox: z.boolean() }).passthrough();

const LinkFile = z
  .object({
    version: z.literal(1),
    databaseId: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
    databaseTitle: z.string().max(300).optional(),
    titleProperty: z.string().min(1).max(300),
    checkboxProperty: z.string().min(1).max(300),
  })
  .strict();
type LinkFile = z.infer<typeof LinkFile>;

// ---- pure helpers ----

const clean = (s: string, max = NOTION_MAX_TITLE): string => s.replace(/\s+/g, ' ').trim().slice(0, max);
/** The merge key: trim, collapse whitespace, case-insensitive. */
export const normalizeTitle = (s: string): string => s.replace(/\s+/g, ' ').trim().toLowerCase();

const UUID32 = /^[0-9a-f]{32}$/i;
const UUID36 = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const hyphenate = (h: string): string => `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`.toLowerCase();
const NOTION_HOSTS = ['notion.so', 'notion.com', 'notion.site'];

/**
 * Strict database reference parser. Accepts a bare 32-hex id (hyphens optional), or an https notion.so / notion.com /
 * notion.site URL whose last path segment ends in a 32-hex id ("Title-<id>" or "<id>"). The `?v=` view id in a copied
 * link is a different id and is deliberately ignored. Returns the canonical hyphenated lowercase id, or null.
 */
export function parseDatabaseId(input: string): string | null {
  const s = input.trim();
  if (UUID32.test(s)) return hyphenate(s);
  if (UUID36.test(s)) return s.toLowerCase();
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  if (!NOTION_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) return null;
  const last = u.pathname.split('/').filter(Boolean).pop() ?? '';
  if (UUID36.test(last)) return last.toLowerCase();
  const m = /(?:^|-)([0-9a-fA-F]{32})$/.exec(last);
  return m?.[1] ? hyphenate(m[1]) : null;
}

const PREFERRED_CHECKBOX = /done|complete|status|finish/i;

/** The database's title column and the checkbox column to sync (a name like Done/Complete/Status wins, else the first checkbox). */
export function pickColumns(properties: Record<string, { type: string }>): { title: string; checkbox: string } {
  const entries = Object.entries(properties);
  const title = entries.find(([, p]) => p.type === 'title')?.[0];
  if (!title) throw new AppError('VALIDATION', 'That Notion database has no title column, so it cannot hold to-do items.');
  const boxes = entries.filter(([, p]) => p.type === 'checkbox').map(([n]) => n);
  const checkbox = boxes.find((n) => PREFERRED_CHECKBOX.test(n)) ?? boxes[0];
  if (!checkbox) {
    throw new AppError('VALIDATION', 'That Notion database has no checkbox column. In Notion, add a Checkbox property (for example "Done") to the database, then link it again.');
  }
  return { title, checkbox };
}

/** The database's date column for the Today tab and planner items (one named like Date/Due/Day wins), or null. */
export function pickDateColumn(properties: Record<string, { type: string }>): string | null {
  const dates = Object.entries(properties).filter(([, p]) => p.type === 'date').map(([n]) => n);
  return dates.find((n) => /date|due|day|when|today/i.test(n)) ?? dates[0] ?? null;
}

interface Remote {
  id: string;
  title: string;
  done: boolean;
}

export function createNotion(d: NotionDeps): Notion {
  const pace = d.paceMs ?? DEFAULT_PACE_MS;
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const running = new Set<string>();

  const saved = () => d.secrets.list().find((s) => s.providerId === NOTION_PROVIDER_ID);
  const workspaceName = (label: string): string | undefined => /^Notion \((.+)\)$/s.exec(label)?.[1];

  async function token(): Promise<string> {
    const ref = saved();
    if (!ref) throw new AppError('PERMISSION_DENIED', 'Connect Notion first (paste an integration secret).');
    const t = await d.secrets.reveal(ref.id);
    d.redactor.register(t);
    return t;
  }

  function notionError(status: number, body: unknown, retryAfter: string | null, what: string): AppError {
    const msg = body && typeof body === 'object' && typeof (body as { message?: unknown }).message === 'string'
      ? d.redactor.redact(clean((body as { message: string }).message, 200))
      : '';
    if (status === 401) return new AppError('PERMISSION_DENIED', 'Notion rejected the integration secret (401). Check it in Notion and connect again.');
    if (status === 403) return new AppError('PERMISSION_DENIED', `Notion refused ${what} (403): the integration lacks permission. Give it read, update and insert content access in its Notion settings.`);
    if (status === 404) return new AppError('NOT_FOUND', `Notion could not find that database while ${what} (404). In Notion open the database, choose ••• → Connections and add your integration, then try again.`);
    if (status === 409) return new AppError('CONFLICT', `Notion reported a conflict while ${what} (409). Wait a moment and run Sync again.`);
    if (status === 429) {
      const secs = Number(retryAfter);
      const wait = Number.isFinite(secs) && secs > 0 ? `${Math.min(Math.ceil(secs), 3600)} seconds` : 'a few seconds';
      return new AppError('BUSY', `Notion is rate-limiting requests. Wait ${wait} and run Sync again; items already synced stay synced.`);
    }
    if (status === 400 || status === 422) return new AppError('VALIDATION', `Notion rejected the request while ${what}${msg ? `: ${msg}` : '.'}`);
    return new AppError('INTERNAL', `Notion returned status ${status} while ${what}.`);
  }

  /** One validated call to the fixed Notion API. `path` must start with "/" and contain only validated ids. */
  async function call<S extends z.ZodType>(tok: string, method: string, path: string, body: unknown, schema: S, what: string): Promise<z.output<S>> {
    const url = `${NOTION_API}${path}`;
    if (!url.startsWith('https://api.notion.com/v1/')) throw new AppError('INTERNAL', 'Refused to contact a host other than api.notion.com.');
    let res: Awaited<ReturnType<NotionFetch>>;
    try {
      res = await d.fetch(url, {
        method,
        headers: { Authorization: `Bearer ${tok}`, 'Notion-Version': NOTION_VERSION, Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        redirect: 'error',
      });
    } catch {
      throw new AppError('INTERNAL', `Could not reach Notion while ${what}. Check your connection and try again.`);
    }
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) throw new AppError('TOO_LARGE', `Notion's reply was too large while ${what}.`);
    const text = await res.text().catch(() => '');
    if (text.length > MAX_RESPONSE_BYTES) throw new AppError('TOO_LARGE', `Notion's reply was too large while ${what}.`);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    if (!res.ok) throw notionError(res.status, json, res.headers.get('retry-after'), what);
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new AppError('INTERNAL', `Notion returned an unexpected response while ${what}.`);
    return parsed.data;
  }

  // ---- the per-project link file (.orbyte/notion.json) ----

  async function readLink(ws: Workspace): Promise<{ link: LinkFile; hash: string } | null> {
    try {
      const f = await ws.read(LINK_PATH);
      const parsed = LinkFile.safeParse(JSON.parse(f.content));
      return parsed.success ? { link: parsed.data, hash: f.hash } : null;
    } catch {
      return null;
    }
  }

  async function writeLink(ws: Workspace, link: LinkFile): Promise<void> {
    const dir = await lstat(join(ws.root, '.orbyte')).catch(() => null);
    if (dir?.isSymbolicLink()) throw new AppError('PATH_REJECTED', 'The .orbyte folder cannot be a link');
    if (!dir) await ws.mkdir('.orbyte');
    let expected: string | null = null;
    try {
      expected = (await ws.read(LINK_PATH)).hash;
    } catch (e) {
      if (!(e instanceof AppError && e.code === 'NOT_FOUND')) throw e;
    }
    await ws.write(LINK_PATH, `${JSON.stringify(link, null, 2)}\n`, expected);
  }

  const requireWs = (ws: Workspace | null): Workspace => {
    if (!ws) throw new AppError('NO_WORKSPACE', 'Open a project folder first.');
    return ws;
  };

  async function status(ws: Workspace | null): Promise<NotionStatus> {
    const ref = saved();
    const name = ref ? workspaceName(ref.label) : undefined;
    const link = ws ? (await readLink(ws))?.link : undefined;
    return {
      connected: !!ref,
      ...(name ? { name } : {}),
      ...(link ? { linked: { ...(link.databaseTitle ? { databaseTitle: link.databaseTitle } : {}) } } : {}),
    };
  }

  async function connect(tokenIn: string): Promise<NotionStatus> {
    if (saved()) throw new AppError('CONFLICT', 'Notion is already connected. Disconnect it first to use a different integration secret.');
    const tok = tokenIn.trim();
    d.redactor.register(tok);
    const me = await call(tok, 'GET', '/users/me', undefined, MeResponse, 'checking the integration secret');
    const name = clean((me.bot?.workspace_name ?? me.name ?? '').replace(/[\u0000-\u001f\u007f]/g, ' '), 70);
    await d.secrets.store({ label: name ? `Notion (${name})` : 'Notion', providerId: NOTION_PROVIDER_ID, value: tok });
    return { connected: true, ...(name ? { name } : {}) };
  }

  async function disconnect(): Promise<NotionStatus> {
    for (const s of d.secrets.list().filter((x) => x.providerId === NOTION_PROVIDER_ID)) await d.secrets.remove(s.id);
    return { connected: !!saved() };
  }

  async function link(wsIn: Workspace | null, database: string): Promise<NotionStatus> {
    const ws = requireWs(wsIn);
    const id = parseDatabaseId(database);
    if (!id) throw new AppError('VALIDATION', 'Paste the link of a Notion database (or its 32-character id).');
    const tok = await token();
    const db = await call(tok, 'GET', `/databases/${id}`, undefined, DatabaseResponse, 'reading the database');
    const cols = pickColumns(db.properties);
    const databaseTitle = clean((db.title ?? []).map((t) => t.plain_text).join(''), 300);
    await writeLink(ws, { version: 1, databaseId: id, ...(databaseTitle ? { databaseTitle } : {}), titleProperty: cols.title, checkboxProperty: cols.checkbox });
    return status(ws);
  }

  async function unlinkProject(wsIn: Workspace | null): Promise<NotionStatus> {
    const ws = requireWs(wsIn);
    const dir = await lstat(join(ws.root, '.orbyte')).catch(() => null);
    if (dir?.isSymbolicLink()) throw new AppError('PATH_REJECTED', 'The .orbyte folder cannot be a link');
    const abs = join(ws.root, '.orbyte', 'notion.json');
    const st = await lstat(abs).catch(() => null);
    if (st) {
      if (st.isSymbolicLink() || !st.isFile()) throw new AppError('PATH_REJECTED', 'The Notion link file is not a regular file');
      await unlink(abs);
    }
    return status(ws);
  }

  function remoteOf(p: z.infer<typeof PageResponse>, link: LinkFile): Remote | null {
    const t = TitleProp.safeParse(p.properties[link.titleProperty]);
    const c = CheckboxProp.safeParse(p.properties[link.checkboxProperty]);
    if (!t.success || !c.success) {
      throw new AppError('VALIDATION', `The linked Notion columns ("${clean(link.titleProperty, 60)}" and "${clean(link.checkboxProperty, 60)}") were renamed, removed or changed type. Unlink and link the database again.`);
    }
    const title = clean(t.data.title.map((x) => x.plain_text).join(''));
    return title ? { id: p.id, title, done: c.data.checkbox } : null; // a page with no title is not a to-do item
  }

  async function readAll(tok: string, link: LinkFile): Promise<Remote[]> {
    const out: Remote[] = [];
    let cursor: string | undefined;
    let seen = 0;
    for (let n = 0; n < MAX_QUERY_REQUESTS; n++) {
      if (n > 0 && pace) await sleep(pace);
      const r = await call(tok, 'POST', `/databases/${link.databaseId}/query`, { page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) }, QueryResponse, 'reading the database');
      for (const p of r.results) {
        seen++;
        if (p.archived || p.in_trash) continue;
        const item = remoteOf(p, link);
        if (item) out.push(item);
      }
      if (!r.has_more) return out;
      if (!r.next_cursor || r.next_cursor === cursor) throw new AppError('INTERNAL', 'Notion returned an unexpected page cursor while reading the database.');
      if (seen >= MAX_NOTION_PAGES) {
        throw new AppError('TOO_LARGE', `This Notion database has more than ${MAX_NOTION_PAGES} items. Orbyte will not sync it, because items it could not read might be created again as duplicates.`);
      }
      cursor = r.next_cursor;
    }
    throw new AppError('INTERNAL', 'Notion kept returning more pages than expected while reading the database.');
  }

  /**
   * Two-way merge by normalized title. Per title: done = (any local copy is done) OR (any Notion copy is done).
   *  - only local  -> one new Notion page (POST /pages)
   *  - only Notion -> returned for the renderer to add
   *  - on both     -> every copy on either side takes the merged done flag (Notion pages are PATCHed)
   * Nothing is deleted anywhere, and a checkbox only ever moves towards done, so "un-ticking" an item on one side is
   * undone by the next sync. Requests are sequential; the first 429 stops the sync (re-running is safe: it is idempotent).
   */
  async function sync(wsIn: Workspace | null, todos: NotionTodo[]): Promise<NotionSyncResult> {
    const ws = requireWs(wsIn);
    if (running.has(ws.root)) throw new AppError('BUSY', 'A Notion sync is already running for this project.');
    running.add(ws.root);
    try {
      const l = await readLink(ws);
      if (!l) throw new AppError('NOT_FOUND', 'This project is not linked to a Notion database yet. Link one first.');
      const { link } = l;
      const tok = await token();
      const remote = await readAll(tok, link);

      const remoteBy = new Map<string, Remote[]>();
      for (const r of remote) {
        const k = normalizeTitle(r.title);
        remoteBy.set(k, [...(remoteBy.get(k) ?? []), r]);
      }
      const localBy = new Map<string, NotionTodo[]>();
      for (const t of todos) {
        const k = normalizeTitle(t.title);
        localBy.set(k, [...(localBy.get(k) ?? []), t]);
      }
      const mergedDone = (k: string): boolean => !!localBy.get(k)?.some((t) => t.done) || !!remoteBy.get(k)?.some((r) => r.done);

      // Notion-only titles, one per title, in Notion order, as many as still fit in the list.
      const room = Math.max(0, NOTION_MAX_TODOS - todos.length);
      const onlyRemote = [...remoteBy.keys()].filter((k) => !localBy.has(k));
      const pulledKeys = onlyRemote.slice(0, room);

      const out: NotionTodo[] = todos.map((t) => ({ title: t.title, done: mergedDone(normalizeTitle(t.title)) }));
      for (const k of pulledKeys) out.push({ title: remoteBy.get(k)![0]!.title, done: mergedDone(k) });

      const toPatch: { id: string; done: boolean }[] = [];
      for (const k of [...localBy.keys(), ...pulledKeys]) {
        const done = mergedDone(k);
        for (const r of remoteBy.get(k) ?? []) if (r.done !== done) toPatch.push({ id: r.id, done });
      }
      const toCreate = [...localBy.entries()].filter(([k]) => !remoteBy.has(k)).map(([k, ts]) => ({ title: clean(ts[0]!.title), done: mergedDone(k) }));

      let updated = 0;
      let created = 0;
      const gap = async () => {
        if (pace) await sleep(pace);
      };
      for (const p of toPatch) {
        await gap();
        await call(tok, 'PATCH', `/pages/${p.id}`, { properties: { [link.checkboxProperty]: { checkbox: p.done } } }, WrittenPage, 'updating a to-do in Notion');
        updated++;
      }
      for (const c of toCreate) {
        await gap();
        await call(
          tok,
          'POST',
          '/pages',
          { parent: { database_id: link.databaseId }, properties: { [link.titleProperty]: { title: [{ text: { content: c.title } }] }, [link.checkboxProperty]: { checkbox: c.done } } },
          WrittenPage,
          'adding a to-do to Notion',
        );
        created++;
      }
      return { todos: out, created, updated, pulled: pulledKeys.length, skipped: onlyRemote.length - pulledKeys.length };
    } finally {
      running.delete(ws.root);
    }
  }

  /** Items dated `date` in the linked database's date column (one named like Date/Due/Day wins), or its open items when it has none. Read only. */
  async function today(wsIn: Workspace | null, date: string): Promise<{ dateColumn: string | null; items: Remote[] }> {
    const ws = requireWs(wsIn);
    const l = await readLink(ws);
    if (!l) throw new AppError('NOT_FOUND', 'Link a Notion database in the To-do tab first.');
    const { link } = l;
    const tok = await token();
    const db = await call(tok, 'GET', `/databases/${link.databaseId}`, undefined, DatabaseResponse, 'reading the database');
    const dateColumn = pickDateColumn(db.properties);
    const filter = dateColumn ? { property: dateColumn, date: { equals: date } } : { property: link.checkboxProperty, checkbox: { equals: false } };
    const r = await call(tok, 'POST', `/databases/${link.databaseId}/query`, { page_size: 100, filter }, QueryResponse, "reading today's items");
    const items = r.results.filter((p) => !p.archived && !p.in_trash).map((p) => remoteOf(p, link)).filter((x): x is Remote => !!x);
    return { dateColumn, items };
  }

  /** Ticks or unticks one item of the linked database (a click in the Today tab). */
  async function setDone(wsIn: Workspace | null, id: string, done: boolean): Promise<{ saved: boolean }> {
    const ws = requireWs(wsIn);
    const l = await readLink(ws);
    if (!l) throw new AppError('NOT_FOUND', 'Link a Notion database in the To-do tab first.');
    if (!NotionId.safeParse(id).success) throw new AppError('VALIDATION', 'Not a Notion page id.');
    await call(await token(), 'PATCH', `/pages/${id}`, { properties: { [l.link.checkboxProperty]: { checkbox: done } } }, WrittenPage, 'updating a to-do in Notion');
    return { saved: true };
  }

  /**
   * One new, unticked item in the linked database (the command bar's "add … to Notion", after the user said yes).
   * With `date` it is a planner item: the database's date column is set to that day, and a database without one is
   * refused rather than guessed at. Only POST /pages on the linked database; nothing else is changed.
   */
  async function add(wsIn: Workspace | null, titleIn: string, date: string | null): Promise<NotionAdded> {
    const ws = requireWs(wsIn);
    const l = await readLink(ws);
    if (!l) throw new AppError('NOT_FOUND', 'This project is not linked to a Notion database yet. Link one in Notes > Notion first.');
    const { link } = l;
    const title = clean(titleIn);
    if (!title) throw new AppError('VALIDATION', 'Nothing to add: the item has no text.');
    if (date !== null && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new AppError('VALIDATION', 'Not a date.');
    const tok = await token();
    let dateColumn: string | null = null;
    if (date) {
      const db = await call(tok, 'GET', `/databases/${link.databaseId}`, undefined, DatabaseResponse, 'reading the database');
      dateColumn = pickDateColumn(db.properties);
      if (!dateColumn) {
        throw new AppError('VALIDATION', 'That Notion database has no date column, so it cannot hold an item for a day. Add a Date property to it in Notion, or add the item without "for today".');
      }
    }
    await call(
      tok,
      'POST',
      '/pages',
      {
        parent: { database_id: link.databaseId },
        properties: {
          [link.titleProperty]: { title: [{ text: { content: title } }] },
          [link.checkboxProperty]: { checkbox: false },
          ...(dateColumn && date ? { [dateColumn]: { date: { start: date } } } : {}),
        },
      },
      WrittenPage,
      'adding an item to Notion',
    );
    return { added: true, title, ...(link.databaseTitle ? { databaseTitle: link.databaseTitle } : {}), dateColumn };
  }

  return { status, connect, disconnect, link, unlink: unlinkProject, sync, today, setDone, add };
}
