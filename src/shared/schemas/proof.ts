// Phase 6 Proof Mode contracts. The renderer names checks; it never sends a command line.
import { z } from 'zod';

export const ProofCheckId = z.enum(['lint', 'typecheck', 'test', 'build']);
export type ProofCheckId = z.infer<typeof ProofCheckId>;

export const ProofState = z.enum(['passed', 'failed', 'skipped', 'unverified']);
export type ProofState = z.infer<typeof ProofState>;

export const ProofRunRequest = z.object({ checks: z.array(ProofCheckId).min(1).max(4) }).strict();

export const ProofHistoryRequest = z.object({ limit: z.number().int().min(1).max(50).optional() }).strict();

export const ProofCheckResult = z
  .object({
    id: ProofCheckId,
    state: ProofState,
    command: z.string().max(300),
    exitCode: z.number().int().nullable(),
    durationMs: z.number().int().nonnegative(),
    revision: z.string().max(64).nullable(),
    evidence: z.string().max(4000),
  })
  .strict();

export const ProofResult = z
  .object({
    revision: z.string().max(64).nullable(),
    dirty: z.boolean().nullable(),
    startedAt: z.number().int(),
    checks: z.array(ProofCheckResult).max(4),
    counts: z.object({ passed: z.number().int(), failed: z.number().int(), skipped: z.number().int(), unverified: z.number().int() }).strict(),
    /** `passed` only when every requested check passed. */
    verdict: z.enum(['passed', 'failed', 'incomplete']),
  })
  .strict();
export type ProofResult = z.infer<typeof ProofResult>;
