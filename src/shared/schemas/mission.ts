// Phase 9 (Mission Control): the plan a user reviews before any worker runs. Pure data; nothing here executes anything.
import { z } from 'zod';

export const MISSION_MAX_NODES = 20;
export const MISSION_DEFAULT_CONCURRENCY = 2;
export const MISSION_HARD_CAP = 3;

/** Repo-relative path or directory prefix. No absolute paths, no `..`, no drive letters. */
const OwnedPath = z
  .string()
  .min(1)
  .max(260)
  .refine((p) => !/^([a-zA-Z]:|[\\/])/.test(p) && !p.split(/[\\/]/).includes('..') && !p.includes('\0'), 'must be a relative path inside the project');

export const MissionNode = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
    title: z.string().min(1).max(120),
    prompt: z.string().min(1).max(8000),
    dependsOn: z.array(z.string()).max(MISSION_MAX_NODES).default([]),
    /** Files or folders this worker may change. Two unordered workers may not overlap. */
    ownedPaths: z.array(OwnedPath).max(50).default([]),
    timeoutMs: z.number().int().min(10_000).max(3_600_000).default(600_000),
    maxRetries: z.number().int().min(0).max(2).default(0),
  })
  .strict();
export type MissionNode = z.infer<typeof MissionNode>;

export const MissionPlan = z
  .object({
    title: z.string().min(1).max(120),
    concurrency: z.number().int().min(1).max(MISSION_HARD_CAP).default(MISSION_DEFAULT_CONCURRENCY),
    /** OUC-5: give workers the project's approved memory (read-only, pinned at mission start). false = isolated workers. */
    context: z.boolean().default(true),
    nodes: z.array(MissionNode).min(1).max(MISSION_MAX_NODES),
  })
  .strict();
export type MissionPlan = z.infer<typeof MissionPlan>;

export type NodeState = 'pending' | 'running' | 'done' | 'failed' | 'cancelled' | 'skipped';

const NodeStateEnum = z.enum(['pending', 'running', 'done', 'failed', 'cancelled', 'skipped']);
export const MissionId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);
export const MissionCheckRequest = z.object({ plan: MissionPlan }).strict();
export const MissionCheckResult = z.union([
  z.object({ ok: z.literal(true), order: z.array(z.string()), layers: z.array(z.array(z.string())) }).strict(),
  z.object({ ok: z.literal(false), errors: z.array(z.string()) }).strict(),
]);
export const MissionStartRequest = z.object({ providerId: z.string().uuid(), plan: MissionPlan }).strict();
export const MissionIdRequest = z.object({ missionId: MissionId }).strict();
export const MissionStarted = z.object({ missionId: MissionId }).strict();
/** Renderer-facing view: the absolute worktree path stays in the main process. */
export const MissionStatus = z
  .object({
    missionId: MissionId,
    running: z.boolean(),
    /** Memory pinned for this mission's workers (not kept across restarts). */
    memory: z.object({ parts: z.array(z.string()), pinnedAt: z.number() }).strict().optional(),
    nodes: z.record(
      z.string(),
      z.object({ state: NodeStateEnum, attempts: z.number().int(), error: z.string().optional(), changed: z.array(z.string()), branch: z.string().optional(), merged: z.boolean().optional(), taskId: z.string().optional() }).strict(),
    ),
  })
  .strict();
export type MissionStatus = z.infer<typeof MissionStatus>;

export const MissionNodeRef = z.object({ missionId: MissionId, nodeId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/) }).strict();
export const MissionList = z.array(MissionStatus);
export const MissionReview = z.object({ patch: z.string(), truncated: z.boolean(), changed: z.array(z.string()) }).strict();
export const MissionApplyResult = z.union([
  z.object({ merged: z.literal(true) }).strict(),
  z.object({ merged: z.literal(false), reason: z.enum(['dirty', 'conflict', 'declined', 'empty']), files: z.array(z.string()) }).strict(),
]);
export const MissionDiscardResult = z.object({ removed: z.number().int() }).strict();
