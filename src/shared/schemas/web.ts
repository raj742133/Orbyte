// The Browser tab: a normal, signed-in-capable browser for the user's own use. The renderer sends intent and the page's on-screen
// rectangle; the main process owns the web contents. Nothing here ever carries page content back, and the agent tools cannot reach it.
import { z } from 'zod';

export const WebEmpty = z.object({}).strict();

export const WebTab = z.object({
  id: z.number().int().nonnegative(),
  title: z.string().max(300),
  url: z.string().max(2048),
  loading: z.boolean(),
  canGoBack: z.boolean(),
  canGoForward: z.boolean(),
  error: z.string().max(300).nullable(),
  /** In-memory profile: nothing is kept after the tab closes. */
  private: z.boolean().optional(),
  /** Named profile with its own logins and cookies; absent for the default profile. */
  profile: z.string().max(32).optional(),
  /** The page's icon as a small image data URL (main fetches and caps it; never a remote URL). */
  favicon: z.string().max(70_000).regex(/^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+$/).optional(),
});
export const WebState = z.object({
  tabs: z.array(WebTab).max(30),
  activeTab: z.number().int().nonnegative().nullable(),
  /** A one-line notice from the main process (a blocked download, a refused address); cleared by the next action. */
  notice: z.string().max(300).nullable(),
  /** Bumped when Ctrl+L was pressed inside a page: the renderer focuses the address bar. */
  focusAddress: z.number().int().nonnegative().optional(),
});

/** Address-bar text: a URL, a host name, or search words. The main process decides which, and refuses unsafe schemes. */
export const WebGo = z.object({ input: z.string().min(1).max(2048) }).strict();
/** Profile names: lowercase letters, digits and dashes (they become storage partition names). */
export const WebProfileName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/);
export const WebTabAction = z.object({ action: z.enum(['new', 'private', 'select', 'close']), id: z.number().int().nonnegative().optional(), profile: WebProfileName.optional() }).strict();
export const WebClear = z.object({ profile: WebProfileName.optional() }).strict();
export const WebNav = z.object({ action: z.enum(['back', 'forward', 'reload', 'stop']) }).strict();
/** Where the page sits in the window, in CSS pixels; `visible` is false whenever another view is showing. */
export const WebBounds = z
  .object({
    x: z.number().min(0).max(20_000),
    y: z.number().min(0).max(20_000),
    width: z.number().min(0).max(20_000),
    height: z.number().min(0).max(20_000),
    visible: z.boolean(),
  })
  .strict();

export type WebTab = z.infer<typeof WebTab>;
export type WebState = z.infer<typeof WebState>;
