// AI commit message (R48): a draft is a proposal for the text box, never a commit. Strict everywhere.
import { z } from 'zod';

/** `confirm` makes the click explicit: the diff leaves the machine only for a call that carries it. */
export const ScmDraftRequest = z.object({ providerId: z.string().min(1).max(100), confirm: z.literal(true) }).strict();

export const ScmExclusionReason = z.enum(['secret', 'binary', 'conflict', 'untracked', 'over-budget', 'unreadable']);
export type ScmExclusionReason = z.infer<typeof ScmExclusionReason>;

export const ScmDraftResult = z
  .object({
    cancelled: z.literal(false),
    /** Plain text. Already stripped of control characters and capped; the renderer still shows it as text only. */
    message: z.string().min(1).max(2000),
    /** Which diff was described: the staged one, or the unstaged one when nothing was staged. */
    source: z.enum(['staged', 'unstaged']),
    /** Files whose content was sent. */
    files: z.number().int().min(0),
    /** Files left out of what was sent, by name only (never content). */
    excluded: z.array(z.object({ path: z.string().max(400), reason: ScmExclusionReason }).strict()).max(100),
    /** True when any file's diff, or the number of files, was cut to fit the size cap. */
    truncated: z.boolean(),
    providerLabel: z.string().max(200),
  })
  .strict();
export type ScmDraftRequest = z.infer<typeof ScmDraftRequest>;
export type ScmDraftResult = z.infer<typeof ScmDraftResult>;

/** A click can end three ways: a draft, the user cancelling, or an error (the Result envelope). */
export const ScmDraftCancelled = z.object({ cancelled: z.literal(true) }).strict();
export const ScmDraftOutcome = z.union([ScmDraftResult, ScmDraftCancelled]);
export type ScmDraftOutcome = z.infer<typeof ScmDraftOutcome>;
