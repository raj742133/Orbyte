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
    nodes: z.array(MissionNode).min(1).max(MISSION_MAX_NODES),
  })
  .strict();
export type MissionPlan = z.infer<typeof MissionPlan>;

export type NodeState = 'pending' | 'running' | 'done' | 'failed' | 'cancelled' | 'skipped';
