// Phase 6 Live Preview contracts. The renderer sends nothing but intent; the main process picks the script,
// the URL and the window. Status is polled.
import { z } from 'zod';
import { WebUrlInput } from './web-url';

export const PreviewEmpty = z.object({}).strict();

export const PreviewDiag = z.object({
  at: z.number(),
  kind: z.enum(['console', 'error', 'load-failed', 'crashed', 'server', 'blocked']),
  text: z.string().max(500),
});

export const PreviewStatus = z.object({
  state: z.enum(['idle', 'starting', 'ready', 'failed']),
  origin: z.string().nullable(),
  message: z.string().nullable(),
  warnings: z.array(z.string()),
  diagnostics: z.array(PreviewDiag),
  dropped: z.number(),
  canGoBack: z.boolean().optional(),
  canGoForward: z.boolean().optional(),
  tabs: z.array(z.object({ id: z.number().int(), title: z.string().max(200), url: z.string().max(2048), loading: z.boolean().optional(), error: z.string().max(300).nullable().optional() })).optional(),
  zoom: z.number().optional(),
  find: z.object({ matches: z.number().int(), active: z.number().int() }).nullable().optional(),
  activeTab: z.number().int().nullable().optional(),
  devtools: z.boolean().optional(),
  fullscreen: z.boolean().optional(),
  attached: z.boolean().optional(),
});

export const PreviewNav = z.object({ action: z.enum(['back', 'forward', 'reload']) }).strict();
export const PreviewDevice = z.object({ device: z.enum(['desktop', 'tablet', 'mobile']) }).strict();
export const PreviewTab = z.object({ action: z.enum(['new', 'select', 'close']), id: z.number().int().nonnegative().optional() }).strict();
export const PreviewZoom = z.object({ action: z.enum(['in', 'out', 'reset']) }).strict();
export const PreviewFind = z.object({ action: z.enum(['find', 'next', 'prev', 'clear']), text: z.string().max(200).optional() }).strict();
export const PreviewDevtools = z.object({ action: z.enum(['open', 'close']) }).strict();
export const PreviewShot = z.object({ untrusted: z.literal(true), width: z.number().int(), height: z.number().int(), mime: z.enum(['image/png', 'image/jpeg']), dataUrl: z.string().max(5_000_000) });
/** Agent-drivable page tools. Everything returned is page-controlled text and is marked untrusted. */
export const PreviewInspect = z
  .object({
    action: z.enum(['text', 'ax', 'click', 'type', 'console', 'network', 'pick']),
    selector: z.string().min(1).max(300).optional(),
    text: z.string().max(2000).optional(),
  })
  .strict();
export const PreviewInspectResult = z.object({ untrusted: z.literal(true), action: z.string(), content: z.string().max(40_000), truncated: z.boolean() });
/** Address bar input. Format is validated against the verified origin in the main process. */
export const PreviewGo = z.object({ url: WebUrlInput }).strict();
export const PreviewOpen = z.object({ url: WebUrlInput }).strict();
export const PreviewFullscreen = z.object({ on: z.boolean().optional() }).strict();
export type PreviewStatus = z.infer<typeof PreviewStatus>;
