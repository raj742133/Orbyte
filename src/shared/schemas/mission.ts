// Phase 9 (Mission Control): the plan a user reviews before any worker runs. Pure data; nothing here executes anything.
import { z } from 'zod';
import { RoutePattern, TaskEffort } from './agent';

export const MISSION_MAX_NODES = 20;
export const MISSION_DEFAULT_CONCURRENCY = 2;
export const MISSION_HARD_CAP = 3;

/** Repo-relative path or directory prefix. No absolute paths, no `..`, no drive letters. */
const OwnedPath = z
  .string()
  .min(1)
  .max(260)
  .refine((p) => !/^([a-zA-Z]:|[\\/])/.test(p) && !p.split(/[\\/]/).includes('..') && !p.includes('\0'), 'must be a relative path inside the project');

const ModelSlug = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/);
export const AgentKind = z.enum(['claude-code', 'agent-cli']);
/** Which agent runs a step. locked = the user chose it (routing never changes a locked step). */
export const NodeAgent = z.object({ kind: AgentKind, model: ModelSlug.optional(), effort: TaskEffort.optional(), locked: z.boolean().optional() }).strict();
export type NodeAgent = z.infer<typeof NodeAgent>;
/** A connected provider (by id only) plus the model and effort to run it with. */
export const RouteTarget = z.object({ providerId: z.string().uuid(), model: ModelSlug.optional(), effort: TaskEffort.optional() }).strict();
/**
 * Per-step routing (provider-routing design): off = every step runs on the mission's provider; by-area = steps whose files
 * are all frontend go to `frontend` (Antigravity), planning and everything else to `default` (Claude Code; providerId
 * falls back to the provider the mission was started with).
 */
export const MissionRouting = z
  .object({
    mode: z.enum(['off', 'by-area']),
    frontend: RouteTarget.optional(),
    default: RouteTarget.partial({ providerId: true }).optional(),
    patterns: z.array(RoutePattern).min(1).max(20).optional(),
  })
  .strict()
  .refine((r) => r.mode === 'off' || !!r.frontend, { message: 'by-area routing needs a frontend provider', path: ['frontend'] });
export type MissionRouting = z.infer<typeof MissionRouting>;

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
    agent: NodeAgent.optional(),
  })
  .strict();
export type MissionNode = z.infer<typeof MissionNode>;

export const STEP_CHECKS = ['lint', 'typecheck', 'test', 'build'] as const;
export const StepCheck = z.enum(STEP_CHECKS);
/** Checks, fixes and second opinion after a step's run. */
export const StepVerify = z
  .object({
    phase: z.enum(['checking', 'fixing', 'reviewing']).optional(),
    checks: z.array(z.object({ id: z.string().max(20), state: z.enum(['passed', 'failed', 'skipped', 'unverified']) }).strict()).max(4),
    verdict: z.enum(['passed', 'failed', 'incomplete', 'unavailable']).optional(),
    fixes: z.number().int().min(0).max(10),
    review: z.object({ by: AgentKind.optional(), verdict: z.enum(['ok', 'changes', 'unclear', 'skipped']), notes: z.string().max(1600) }).strict().optional(),
  })
  .strict();
export type StepVerify = z.infer<typeof StepVerify>;

export const MissionPlan = z
  .object({
    title: z.string().min(1).max(120),
    concurrency: z.number().int().min(1).max(MISSION_HARD_CAP).default(MISSION_DEFAULT_CONCURRENCY),
    /** OUC-5: give workers the project's approved memory (read-only, pinned at mission start). false = isolated workers. */
    context: z.boolean().default(true),
    nodes: z.array(MissionNode).min(1).max(MISSION_MAX_NODES),
    routing: MissionRouting.optional(),
    /** After each step: run these npm scripts in its worktree; failures go back to the step's agent, up to fixAttempts times. */
    checks: z.array(StepCheck).max(4).refine((a) => new Set(a).size === a.length, 'no repeats').optional(),
    fixAttempts: z.number().int().min(0).max(3).optional(),
    /** After each step: the other connected agent reviews the diff; its issues go back to the step's agent once. */
    review: z.boolean().optional(),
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
/** Where a step runs and why (shown with a provider logo in the Missions panel). */
export const NodeRoute = z
  .object({
    kind: AgentKind,
    model: ModelSlug.optional(),
    effort: TaskEffort.optional(),
    reason: z.string().max(300),
    matched: z.array(z.string().max(300)).max(5),
    source: z.enum(['locked', 'by-area', 'off']),
    /** Antigravity failed; the step waits for the user (Retry on Claude Code / give up). Never retried by itself. */
    awaitingFallback: z.boolean().optional(),
    fallback: z.object({ from: AgentKind, error: z.string().max(400), at: z.number() }).strict().optional(),
  })
  .strict();
export type NodeRoute = z.infer<typeof NodeRoute>;
export const MissionRouteRequest = z.object({ plan: MissionPlan, providerId: z.string().uuid().optional() }).strict();
export const MissionRouteResult = z.object({ nodes: z.record(z.string(), NodeRoute) }).strict();
/** Override one step's agent: a pending step is locked to it; a step waiting after an Antigravity failure retries on it (claude-code) or gives up (null). */
export const MissionSetNodeAgentRequest = z
  .object({ missionId: MissionId, nodeId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/), agent: NodeAgent.omit({ locked: true }).nullable() })
  .strict();
/** Renderer-facing view: the absolute worktree path stays in the main process. */
export const MissionStatus = z
  .object({
    missionId: MissionId,
    running: z.boolean(),
    /** Memory pinned for this mission's workers (not kept across restarts). */
    memory: z.object({ parts: z.array(z.string()), pinnedAt: z.number() }).strict().optional(),
    nodes: z.record(
      z.string(),
      z.object({ state: NodeStateEnum, attempts: z.number().int(), error: z.string().optional(), changed: z.array(z.string()), branch: z.string().optional(), merged: z.boolean().optional(), taskId: z.string().optional(), route: NodeRoute.optional(), verify: StepVerify.optional() }).strict(),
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
