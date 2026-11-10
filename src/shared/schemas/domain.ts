// Blueprint §4 minimum domain types. Later phases persist and use these; Phase 1 only defines them.
import { z } from 'zod';

export const TaskStatus = z.enum(['queued', 'running', 'awaiting-approval', 'completed', 'failed', 'cancelled']);
export const VerificationState = z.enum(['passed', 'failed', 'skipped', 'unverified']);
export const CapabilityState = z.enum(['supported', 'unsupported', 'unknown']);

const countOrUnknown = z.union([z.number().int().nonnegative(), z.literal('unknown')]);

export const ModelCapability = z
  .object({
    providerId: z.string().min(1),
    modelId: z.string().min(1),
    contextWindow: countOrUnknown,
    maxOutputTokens: countOrUnknown,
    supportsStreaming: CapabilityState,
    supportsNativeToolCalls: CapabilityState,
    supportsVision: CapabilityState,
    supportsCancellation: CapabilityState,
  })
  .strict();

export const ModelRouteDecision = z
  .object({
    id: z.string().min(1),
    taskId: z.string().min(1),
    taskClass: z.string().min(1),
    selectedProviderId: z.string().min(1),
    selectedModelId: z.string().min(1),
    effortCeiling: z.enum(['low', 'medium']),
    reason: z.string(),
    excludedAlternatives: z.array(z.object({ providerId: z.string(), reason: z.string() }).strict()),
    isManualOverride: z.boolean(),
  })
  .strict();

export const TaskRun = z
  .object({
    id: z.string().min(1),
    parentTaskId: z.string().optional(),
    workspaceId: z.string().min(1),
    worktreePath: z.string().optional(),
    mode: z.enum(['approval-first', 'autonomous']),
    status: TaskStatus,
    routeDecisionId: z.string().optional(),
    /** Chat title: the first message unless renamed. */
    title: z.string().max(120).optional(),
    createdAt: z.number(),
    updatedAt: z.number(),
  })
  .strict();

export const AgentEvent = z
  .object({
    id: z.string().min(1),
    schemaVersion: z.number().int().positive(),
    taskId: z.string().min(1),
    agentId: z.string().min(1),
    timestamp: z.number(),
    type: z.string().min(1),
    summary: z.string(),
    redactedPayloadJson: z.string(),
    artifactId: z.string().optional(),
  })
  .strict();

export const VerificationRun = z
  .object({
    id: z.string().min(1),
    taskId: z.string().min(1),
    workspaceRevisionHash: z.string(),
    timestamp: z.number(),
    overallState: VerificationState,
    checks: z.array(
      z
        .object({
          name: z.string(),
          command: z.string().optional(),
          state: VerificationState,
          exitCode: z.number().int().optional(),
          durationMs: z.number().nonnegative().optional(),
          artifactId: z.string().optional(),
        })
        .strict(),
    ),
  })
  .strict();

export type ModelCapability = z.infer<typeof ModelCapability>;
export type ModelRouteDecision = z.infer<typeof ModelRouteDecision>;
export type TaskRun = z.infer<typeof TaskRun>;
export type AgentEvent = z.infer<typeof AgentEvent>;
export type VerificationRun = z.infer<typeof VerificationRun>;
