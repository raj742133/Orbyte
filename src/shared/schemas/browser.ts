// Headless-Chrome page reading. The URL is checked again in main (http/https only, no credentials); the text is untrusted page content.
import { z } from 'zod';
import { WebUrlInput } from './web-url';

export const BrowserReadRequest = z.object({ url: WebUrlInput }).strict();
export const BrowserReadResult = z
  .object({ url: z.string().max(2048), title: z.string().max(500), text: z.string().max(45_000), truncated: z.boolean() })
  .strict();
export type BrowserReadResult = z.infer<typeof BrowserReadResult>;
