// Phase 4 contracts: Flight Recorder events, patch artifacts, approvals, and the untrusted model turn.
import { z } from 'zod';
import { AgentEvent, TaskRun, TaskStatus } from './domain';

export const EVENT_SCHEMA_VERSION = 1 as const;

export const EventType = z.enum([
  'task.created',
  'user.message',
  'task.undone',
  'checkpoint.not-persisted',
  'task.status',
  'task.interrupted',
  'model.response',
  'patch.prepared',
  'patch.rejected-by-engine',
  'approval.requested',
  'approval.granted',
  'approval.rejected',
  'patch.applied',
  'patch.failed',
  'patch.expired',
  'provider.run',
  'skills.used',
  'attachments.added',
  'agent.direct-edit',
  'context.supplied',
  'context.external-change',
  'error',
]);
export type EventType = z.infer<typeof EventType>;

export const PatchArtifactState = z.enum(['pending', 'approved', 'rejected', 'applied', 'failed', 'expired']);

export const PatchArtifact = z
  .object({
    id: z.string().min(1),
    taskId: z.string().min(1),
    path: z.string().min(1),
    baseHash: z.string().nullable(),
    newHash: z.string(),
    /** Redacted before persistence; for review/audit only, never re-applied. */
    diff: z.string(),
    state: PatchArtifactState,
    createdAt: z.number(),
    updatedAt: z.number(),
  })
  .strict();
export type PatchArtifact = z.infer<typeof PatchArtifact>;

/** Untrusted model output, validated before anything acts on it. */
const MAX = 1024 * 1024;
export const PatchOpInput = z
  .object({ path: z.string().min(1).max(1024), search: z.string().max(MAX), replace: z.string().max(MAX) })
  .strict();
export const ModelTurn = z.discriminatedUnion('type', [
  z.object({ type: z.literal('patch'), message: z.string().max(10_000), ops: z.array(PatchOpInput).min(1).max(20) }).strict(),
  z.object({ type: z.literal('final'), message: z.string().max(10_000) }).strict(),
]);
export type ModelTurn = z.infer<typeof ModelTurn>;

export const TaskIdRequest = z.object({ taskId: z.string().uuid() }).strict();
/** Starts a task with a stored provider. The renderer names the provider by id only; never a command or path. */
export const TaskEffort = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);
/** One image attached to a message (a video arrives as still frames with `source`). Main re-checks the bytes; `mime` is only a hint. */
export const TaskAttachment = z
  .object({
    name: z.string().min(1).max(120),
    mime: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
    /** Base64 of the encoded image (no data: prefix). */
    data: z.string().min(8).max(9_000_000).regex(/^[A-Za-z0-9+/]+={0,2}$/),
    /** The video this frame was taken from, and where (seconds). */
    source: z.string().min(1).max(120).optional(),
    at: z.number().min(0).max(86_400).optional(),
  })
  .strict();
export const TaskRunRequest = z
  .object({
    /** Images the agent should look at (at most 12; main validates them again and saves them to the app's data folder). */
    attachments: z.array(TaskAttachment).max(12).optional(),
    providerId: z.string().uuid(),
    prompt: z.string().trim().min(1).max(8000),
    /** Continue this existing chat (a follow-up) instead of starting a new one. */
    taskId: z.string().min(1).max(100).optional(),
    /** Opt this run in to bounded autonomy (file patches auto-applied under budgets). Only the renderer request sets it. */
    autonomous: z.boolean().optional(),
    /** Per-run overrides; the model slug is validated like the provider's (never starts with `-`). */
    model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/).optional(),
    effort: TaskEffort.optional(),
  })
  .strict();
export const TaskUndoResult = z.object({ undone: z.number().int().min(0), skipped: z.number().int().min(0) }).strict();
export const TaskCancelResult = z.object({ cancelled: z.boolean() }).strict();
export const ApprovalDecisionRequest = z
  .object({ taskId: z.string().uuid(), patchId: z.string().uuid(), decision: z.enum(['approve', 'reject']) })
  .strict();
export const TaskExport = z
  .object({ schemaVersion: z.literal(EVENT_SCHEMA_VERSION), task: TaskRun, events: z.array(AgentEvent), artifacts: z.array(PatchArtifact) })
  .strict();

export { AgentEvent, TaskRun, TaskStatus };
