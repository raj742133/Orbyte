import { z } from 'zod';

// Optional Notion sync for the per-project to-do list. The integration token never crosses IPC: the renderer sends it
// once to `notion:connect` and from then on sees only `connected` and the workspace name.
// These limits mirror the renderer's TODO.md limits (src/renderer/src/todos.ts); shared code cannot import from the renderer.
export const NOTION_MAX_TODOS = 500;
export const NOTION_MAX_TITLE = 300;

/** A Notion internal-integration secret ("secret_..." / "ntn_..."): URL-safe characters only, so it can never break a header. */
export const NotionConnectRequest = z
  .object({ token: z.string().trim().min(20).max(300).regex(/^[A-Za-z0-9_-]+$/, 'That does not look like a Notion integration secret') })
  .strict();

/** A database URL or a bare 32-hex id; main parses it strictly. */
export const NotionLinkRequest = z.object({ database: z.string().trim().min(1).max(2000) }).strict();

export const NotionTodo = z.object({ title: z.string().trim().min(1).max(NOTION_MAX_TITLE), done: z.boolean() }).strict();
export const NotionSyncRequest = z.object({ todos: z.array(NotionTodo).max(NOTION_MAX_TODOS) }).strict();

/** Today tab: the linked database's items dated today (when it has a date column), else its open items. */
export const NotionTodayRequest = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).strict();
export const NotionToday = z
  .object({
    dateColumn: z.string().max(300).nullable(),
    items: z.array(z.object({ id: z.string().max(40), title: z.string().max(NOTION_MAX_TITLE), done: z.boolean() }).strict()).max(500),
  })
  .strict();
export const NotionSetDone = z.object({ id: z.string().regex(/^[0-9a-fA-F-]{32,36}$/), done: z.boolean() }).strict();
/** Command bar: one new item in the linked database; `date` (local YYYY-MM-DD) makes it a planner item for that day. */
export const NotionAddRequest = z
  .object({ title: z.string().trim().min(1).max(NOTION_MAX_TITLE), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable() })
  .strict();
export const NotionAdded = z
  .object({ added: z.literal(true), title: z.string().max(NOTION_MAX_TITLE), databaseTitle: z.string().max(300).optional(), dateColumn: z.string().max(300).nullable() })
  .strict();
export const NotionStatus = z
  .object({
    connected: z.boolean(),
    /** The Notion workspace the token belongs to (display only). */
    name: z.string().max(200).optional(),
    /** Present when the current project is linked to a database. */
    linked: z.object({ databaseTitle: z.string().max(300).optional() }).strict().optional(),
  })
  .strict();

export const NotionSyncResult = z
  .object({
    /** Local items first (in the order sent, done flags merged), then the items that exist only in Notion. */
    todos: z.array(NotionTodo).max(NOTION_MAX_TODOS),
    /** Local-only items created as new Notion pages. */
    created: z.number().int().min(0),
    /** Notion pages whose checkbox was changed to match (done wins on either side). */
    updated: z.number().int().min(0),
    /** Notion-only items added to the returned list. */
    pulled: z.number().int().min(0),
    /** Notion-only items left out because the list is already at its size limit. */
    skipped: z.number().int().min(0),
  })
  .strict();

export type NotionConnectRequest = z.infer<typeof NotionConnectRequest>;
export type NotionLinkRequest = z.infer<typeof NotionLinkRequest>;
export type NotionTodo = z.infer<typeof NotionTodo>;
export type NotionSyncRequest = z.infer<typeof NotionSyncRequest>;
export type NotionStatus = z.infer<typeof NotionStatus>;
export type NotionSyncResult = z.infer<typeof NotionSyncResult>;
export type NotionAddRequest = z.infer<typeof NotionAddRequest>;
export type NotionAdded = z.infer<typeof NotionAdded>;
