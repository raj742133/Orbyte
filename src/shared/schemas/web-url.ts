// URL fields that reach a browser view. The schema only refuses dangerous schemes; main still checks the origin and credentials.
import { z } from 'zod';

export const DANGEROUS_URL_SCHEME = /^(javascript|data|file|vbscript|blob|about|chrome|view-source):/i;
export const WebUrlInput = z
  .string()
  .min(1)
  .max(2048)
  .refine((u) => !DANGEROUS_URL_SCHEME.test(u.trim()), 'Only http and https URLs are allowed');
