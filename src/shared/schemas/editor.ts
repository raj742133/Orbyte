// highlight_code / clear_highlights: the agent points at lines in the editor. Validated in main (tool arguments from
// the model are untrusted) and again in the renderer before any decoration is drawn. Labels are shown as plain text.
import { z } from 'zod';

export const MAX_HIGHLIGHT_RANGES = 20;
export const RelPath = z
  .string()
  .min(1)
  .max(1024)
  .refine((p) => !/^([A-Za-z]:|[\\/])/.test(p) && !p.split(/[\\/]/).includes('..') && !p.includes('\0'), 'Use a path inside the project.');
export const HighlightRange = z
  .object({
    startLine: z.number().int().min(1).max(1_000_000),
    endLine: z.number().int().min(1).max(1_000_000),
    label: z.string().trim().min(1).max(120).optional(),
  })
  .strict()
  .refine((r) => r.endLine >= r.startLine, { message: 'endLine must be at or after startLine', path: ['endLine'] });
export type HighlightRange = z.infer<typeof HighlightRange>;

/** Tool arguments for highlight_code. */
export const HighlightArgs = z.object({ path: RelPath, ranges: z.array(HighlightRange).min(1).max(MAX_HIGHLIGHT_RANGES) }).strict();
/** Tool arguments for clear_highlights: one file, or every file when path is omitted. */
export const ClearHighlightArgs = z.object({ path: RelPath.optional() }).strict();

/**
 * Tool arguments for open_file (and the Antigravity `[[open:path#Lx-y]]` marker): open a project file in the Code tab,
 * optionally at a line range, which is then highlighted. endLine needs startLine.
 */
export const OpenFileArgs = z
  .object({
    path: RelPath,
    startLine: z.number().int().min(1).max(1_000_000).optional(),
    endLine: z.number().int().min(1).max(1_000_000).optional(),
    label: z.string().trim().min(1).max(120).optional(),
  })
  .strict()
  .refine((a) => a.endLine === undefined || (a.startLine !== undefined && a.endLine >= a.startLine), { message: 'endLine needs startLine and must be at or after it', path: ['endLine'] });
export type OpenFileArgs = z.infer<typeof OpenFileArgs>;

/** Main -> renderer `editor:highlight`. `ranges` empty with `clear` set removes highlights. */
export const EditorHighlightEvent = z
  .object({
    projectId: z.string().min(1).max(64),
    /** Omitted only with clear (= all files). */
    path: RelPath.optional(),
    ranges: z.array(HighlightRange).max(MAX_HIGHLIGHT_RANGES),
    clear: z.boolean(),
    /** open_file without lines: open the file in the Code tab, draw nothing. */
    open: z.boolean().optional(),
    at: z.number(),
  })
  .strict();
export type EditorHighlightEvent = z.infer<typeof EditorHighlightEvent>;

/** Main -> renderer `agent:changed`: an agent tool wrote a board or the to-do list, so the matching panel re-reads it. Carries no content. */
export const AgentChangedEvent = z.object({ projectId: z.string().min(1).max(64), kind: z.enum(['board', 'todos']), path: RelPath, at: z.number() }).strict();
export type AgentChangedEvent = z.infer<typeof AgentChangedEvent>;
