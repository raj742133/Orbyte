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
  'approval.partial',
  'patch.applied',
  'patch.failed',
  'patch.expired',
  'provider.run',
  'provider.switched',
  'route.decided',
  /** A mission step that failed on Antigravity was retried on Claude Code after the user chose to. */
  'route.fallback',
  'skills.used',
  'attachments.added',
  'agent.direct-edit',
  'context.supplied',
  'context.external-change',
  /** The editor's open file (or selection) was quoted into the prompt as untrusted context. */
  'context.open-file',
  /** The chat's earlier messages were summarized (auto or "Compact now"); later turns are seeded with the summary. */
  'context.compacted',
  'context.compact-failed',
  /** This chat is a fork ("Fork from here") or side chat of another chat. */
  'fork.created',
  /** A fork's first Claude Code turn resumed the parent's session with --fork-session. */
  'fork.resumed',
  /** "Ask in side chat": the quoted text the side question is about. */
  'chat.side',
  /** A chat file exported on another PC was imported as this chat. */
  'chat.imported',
  /** Checks ran on a scratch copy with a waiting change applied ("Check before approving"). */
  'patch.checked',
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
/**
 * Fork a chat. `upToEventId`: the fork keeps the conversation up to and including that message (a recorded event of
 * the chat; omitted = the whole chat). `side`: an "Ask in side chat" record (nested under the parent, hidden from the
 * main list). `quote`: the part of the message the side question is about (untrusted model text, shown and seeded as text).
 */
export const TaskForkRequest = z
  .object({
    taskId: z.string().uuid(),
    upToEventId: z.string().min(1).max(100).optional(),
    side: z.boolean().optional(),
    quote: z.string().max(4000).optional(),
  })
  .strict();
/** Summarize a chat's conversation so far now ("Compact now"), with the provider the user picked. */
export const TaskCompactRequest = z
  .object({
    taskId: z.string().uuid(),
    providerId: z.string().uuid(),
    model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/).optional(),
  })
  .strict();
export const TaskCompactResult = z.object({ compacted: z.boolean(), messages: z.number().int().min(0) }).strict();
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
const ModelSlug = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/);
/** One glob for auto-routing (`**`, `*`, `?` and path characters only). */
export const RoutePattern = z.string().min(1).max(120).regex(/^[A-Za-z0-9_@.\-/*?]+$/);
/**
 * Per-chat opt-in: main decides each turn with routeTurn() whether it goes to this Antigravity provider instead of the
 * requested one. Omitted = the requested provider runs (a manual choice always wins: the renderer then omits this).
 */
export const TaskAutoRoute = z
  .object({
    frontendProviderId: z.string().uuid(),
    model: ModelSlug.optional(),
    effort: TaskEffort.optional(),
    patterns: z.array(RoutePattern).min(1).max(20).optional(),
  })
  .strict();
export type TaskAutoRoute = z.infer<typeof TaskAutoRoute>;
/** A workspace-relative path and an optional 1-based inclusive line range. No absolute paths, no `..` segments. */
export const TaskActiveFile = z
  .object({
    path: z
      .string()
      .min(1)
      .max(1024)
      .refine((p) => !/^([A-Za-z]:|[\\/])/.test(p) && !p.split(/[\\/]/).includes('..') && !p.includes('\0'), 'Expected a workspace-relative path'),
    startLine: z.number().int().min(1).max(1_000_000).optional(),
    endLine: z.number().int().min(1).max(1_000_000).optional(),
  })
  .strict()
  .refine((f) => f.endLine === undefined || (f.startLine !== undefined && f.endLine >= f.startLine), { message: 'endLine needs a startLine at or before it', path: ['endLine'] });
export type TaskActiveFile = z.infer<typeof TaskActiveFile>;
export const TaskRunRequest = z
  .object({
    autoRoute: TaskAutoRoute.optional(),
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
    /** The editor's open file (and selection) as context. Main re-reads it through the workspace policy; the renderer sends only the path. */
    activeFile: TaskActiveFile.optional(),
  })
  .strict();
export const TaskUndoResult = z.object({ undone: z.number().int().min(0), skipped: z.number().int().min(0) }).strict();
export const TaskCancelResult = z.object({ cancelled: z.boolean() }).strict();
export const ApprovalDecisionRequest = z
  .object({
    taskId: z.string().uuid(),
    patchId: z.string().uuid(),
    decision: z.enum(['approve', 'reject']),
    /** With approve: only these change blocks (0-based, in diff order) are applied; the rest are skipped. */
    keep: z.array(z.number().int().min(0).max(10_000)).min(1).max(10_000).optional(),
  })
  .strict();
/** In-editor review of a waiting patch: which one. */
export const ApprovalPreviewRequest = z.object({ taskId: z.string().uuid(), patchId: z.string().uuid() }).strict();
const PREVIEW_MAX = 4 * 1024 * 1024;
/** Base and proposed text from the patch engine (never the model's own diff). `base` is null for a new file. */
export const ApprovalPreview = z
  .object({
    path: z.string().min(1).max(1024),
    base: z.string().max(PREVIEW_MAX).nullable(),
    proposed: z.string().max(PREVIEW_MAX),
    /** Full-file diff from the engine; its change blocks (shared/diff-blocks) are what approvals:decide `keep` indexes. */
    diff: z.string().max(PREVIEW_MAX * 2),
  })
  .strict();
export type ApprovalPreview = z.infer<typeof ApprovalPreview>;
export const TaskExport = z
  .object({ schemaVersion: z.literal(EVENT_SCHEMA_VERSION), task: TaskRun, events: z.array(AgentEvent), artifacts: z.array(PatchArtifact) })
  .strict();

export { AgentEvent, TaskRun, TaskStatus };
