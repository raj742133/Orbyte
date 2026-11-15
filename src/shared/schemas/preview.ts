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
});

export const PreviewNav = z.object({ action: z.enum(['back', 'forward', 'reload']) }).strict();
export const PreviewDevice = z.object({ device: z.enum(['desktop', 'tablet', 'mobile']) }).strict();
export type PreviewStatus = z.infer<typeof PreviewStatus>;
