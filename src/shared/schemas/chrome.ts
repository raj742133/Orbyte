// Live Chrome view contracts: a real (headless) Chrome rendered into the panel as screencast frames with forwarded input.
// The renderer sends intent and coordinates only; main owns Chrome, the CDP socket and every navigation decision.
import { z } from 'zod';
import { WebUrlInput } from './web-url';

const Id = z.string().min(1).max(64);
const Url = WebUrlInput;

export const ChromeTabInfo = z.object({ id: Id, title: z.string().max(300), url: z.string().max(2048) }).strict();
export const ChromeState = z
  .object({ running: z.boolean(), tabs: z.array(ChromeTabInfo), active: Id.nullable(), message: z.string().max(300).nullable() })
  .strict();
export type ChromeState = z.infer<typeof ChromeState>;

export const ChromeEmpty = z.object({}).strict();
export const ChromeOpen = z.object({ url: Url.optional() }).strict();
export const ChromeTab = z.object({ action: z.enum(['new', 'select', 'close']), id: Id.optional(), url: Url.optional() }).strict();
export const ChromeGo = z.object({ url: Url }).strict();
export const ChromeNav = z.object({ action: z.enum(['back', 'forward', 'reload']) }).strict();

const Mods = z.number().int().min(0).max(15).optional();
export const ChromeInput = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('mouse'), type: z.enum(['move', 'down', 'up']), x: z.number().min(0).max(20000), y: z.number().min(0).max(20000), button: z.enum(['left', 'middle', 'right']).optional(), clicks: z.number().int().min(1).max(3).optional(), modifiers: Mods }).strict(),
  z.object({ kind: z.literal('wheel'), x: z.number().min(0).max(20000), y: z.number().min(0).max(20000), dx: z.number().min(-5000).max(5000), dy: z.number().min(-5000).max(5000) }).strict(),
  z.object({ kind: z.literal('key'), type: z.enum(['down', 'up']), key: z.string().min(1).max(32), code: z.string().max(32).optional(), modifiers: Mods }).strict(),
  z.object({ kind: z.literal('resize'), width: z.number().int().min(200).max(4000), height: z.number().int().min(150).max(4000) }).strict(),
]);
export type ChromeInput = z.infer<typeof ChromeInput>;

export const ChromeFrame = z.object({ tabId: Id, data: z.string(), width: z.number().int(), height: z.number().int() }).strict();
export type ChromeFrame = z.infer<typeof ChromeFrame>;
