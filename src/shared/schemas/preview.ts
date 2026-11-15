// Phase 6 Live Preview contracts. The renderer sends nothing but intent; the main process picks the script,
// the URL and the window. Status is polled.
import { z } from 'zod';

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
  tabs: z.array(z.object({ id: z.number().int(), title: z.string().max(200), url: z.string().max(2048) })).optional(),
  activeTab: z.number().int().nullable().optional(),
});

export const PreviewNav = z.object({ action: z.enum(['back', 'forward', 'reload']) }).strict();
export const PreviewDevice = z.object({ device: z.enum(['desktop', 'tablet', 'mobile']) }).strict();
export const PreviewTab = z.object({ action: z.enum(['new', 'select', 'close']), id: z.number().int().nonnegative().optional() }).strict();
/** Address bar input. Format is validated against the verified origin in the main process. */
export const PreviewGo = z.object({ url: z.string().min(1).max(2048) }).strict();
export type PreviewStatus = z.infer<typeof PreviewStatus>;
