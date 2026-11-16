// Phase 3 provider, capability and routing schemas (blueprint §4, §5). Every capability is
// supported | unsupported | unknown with evidence; nothing is assumed from a provider's name.
import { z } from 'zod';
import { CapabilityState } from './domain';

export const ProviderKind = z.enum(['gradio-space', 'gradio-zerogpu', 'gradio-custom', 'agent-cli', 'claude-code']);
export const Billing = z.enum(['free', 'quota', 'paid', 'unknown']);
export const Privacy = z.enum(['local', 'hosted-private', 'hosted-public', 'unknown']);
export const TaskClass = z.enum(['code-edit', 'explain', 'review', 'chat', 'general']);

/** Capabilities tracked independently (blueprint §5). `auth`/`billing`/`privacy` live on the provider itself. */
export const CAPABILITY_KEYS = ['streaming', 'toolCalling', 'vision', 'cancellation'] as const;
export const CapabilityKey = z.enum(CAPABILITY_KEYS);

export const CapabilityEvidence = z
  .object({
    state: CapabilityState,
    evidence: z.string().max(500),
    verifiedAt: z.number().int().nonnegative().nullable(),
  })
  .strict();

export const ProviderCapabilities = z
  .object({
    streaming: CapabilityEvidence,
    toolCalling: CapabilityEvidence,
    vision: CapabilityEvidence,
    cancellation: CapabilityEvidence,
    contextWindow: z.union([z.number().int().nonnegative(), z.literal('unknown')]),
    maxOutputTokens: z.union([z.number().int().nonnegative(), z.literal('unknown')]),
  })
  .strict();

const UNKNOWN_EVIDENCE = { state: 'unknown', evidence: 'Not verified', verifiedAt: null } as const;
export const unknownCapabilities = (): ProviderCapabilities => ({
  streaming: { ...UNKNOWN_EVIDENCE },
  toolCalling: { ...UNKNOWN_EVIDENCE },
  vision: { ...UNKNOWN_EVIDENCE },
  cancellation: { ...UNKNOWN_EVIDENCE },
  contextWindow: 'unknown',
  maxOutputTokens: 'unknown',
});

/** `owner/space-name` (a Hugging Face Space id) or an https URL for a custom Gradio app. */
const SPACE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
export const GradioTarget = z
  .string()
  .trim()
  .min(3)
  .max(300)
  .refine((v) => SPACE_ID.test(v) || /^https:\/\/[^\s/]+(\/\S*)?$/.test(v), 'Expected owner/space or an https URL');

/**
 * `agent-cli` target: a locally installed Antigravity CLI. There is deliberately no executable path here: a path
 * registered over IPC would let a compromised renderer run any file. The adapter resolves the fixed name `agy`
 * from PATH in the main process only.
 *  - `login`: the CLI's own cached Google sign-in (uses the user's plan quota). Google's terms say wrapping `agy`
 *    in third-party apps is not supported on consumer plans, so this needs an explicit acknowledgement.
 *  - `api-key`: GEMINI_API_KEY from the secret store (also needs modelProvider "gemini" in the CLI's own settings).
 *  - `adc`: Google Cloud Application Default Credentials (AGY_ADC_AUTH=true).
 */
export const AgentCliMode = z.enum(['login', 'api-key', 'adc']);
export const AgentCliTarget = z
  .object({
    command: z.literal('agy'),
    mode: AgentCliMode,
    loginTermsAcknowledged: z.boolean().default(false),
    /** A model slug from `agy models`. Must not start with `-` so it can never be read as a flag. */
    model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/).optional(),
    timeoutMs: z.number().int().min(10_000).max(1_800_000).default(300_000),
  })
  .strict()
  .refine((t) => t.mode !== 'login' || t.loginTermsAcknowledged, {
    message: "Login mode requires acknowledging Google's terms",
    path: ['loginTermsAcknowledged'],
  });
export type AgentCliTarget = z.infer<typeof AgentCliTarget>;

export function parseAgentCliTarget(target: string): { ok: true; value: AgentCliTarget } | { ok: false; message: string } {
  let json: unknown;
  try {
    json = JSON.parse(target);
  } catch {
    return { ok: false, message: 'Target must be a JSON object' };
  }
  const r = AgentCliTarget.safeParse(json);
  return r.success
    ? { ok: true, value: r.data }
    : { ok: false, message: r.error.issues.slice(0, 2).map((i) => `${i.path.join('.') || 'target'} ${i.message}`).join('; ') };
}

/**
 * `claude-code` target: the locally installed Claude Code CLI, resolved by fixed name from PATH in the main process.
 * Orbyte never reads its credentials; sign-in happens in the CLI itself (`claude auth login`). Runs are read-only
 * (plan mode, Read/Glob/Grep only); file changes come back as patch proposals through Orbyte's approval flow.
 * Signing in with a claude.ai plan through a third-party app is a grey area in Anthropic's terms, so it needs an
 * explicit acknowledgement.
 */
export const ClaudeCodeTarget = z
  .object({
    command: z.literal('claude'),
    loginTermsAcknowledged: z.boolean().default(false),
    /** `propose` (default): read-only, changes come back as patches. `act`: the CLI may edit files and run commands, each one approved in a native Orbyte dialog. */
    agentMode: z.enum(['propose', 'act']).default('propose'),
    model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:\-\[\]]{0,99}$/).optional(),
    timeoutMs: z.number().int().min(10_000).max(1_800_000).default(300_000),
  })
  .strict()
  .refine((t) => t.loginTermsAcknowledged, { message: 'Acknowledge the sign-in terms notice first', path: ['loginTermsAcknowledged'] });
export type ClaudeCodeTarget = z.infer<typeof ClaudeCodeTarget>;

export function parseClaudeCodeTarget(target: string): { ok: true; value: ClaudeCodeTarget } | { ok: false; message: string } {
  let json: unknown;
  try {
    json = JSON.parse(target);
  } catch {
    return { ok: false, message: 'Target must be a JSON object' };
  }
  const r = ClaudeCodeTarget.safeParse(json);
  return r.success
    ? { ok: true, value: r.data }
    : { ok: false, message: r.error.issues.slice(0, 2).map((i) => `${i.path.join('.') || 'target'} ${i.message}`).join('; ') };
}

export const ProviderInput = z
  .object({
    label: z.string().trim().min(1).max(100),
    kind: ProviderKind,
    target: z.string().trim().min(3).max(600),
    secretRefId: z.string().uuid().optional(),
    billing: Billing.default('unknown'),
    privacy: Privacy.default('unknown'),
    /** Measured typical latency in ms, if the user has measured it. */
    latencyMs: z.union([z.number().int().positive(), z.literal('unknown')]).default('unknown'),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.kind === 'agent-cli') {
      const t = parseAgentCliTarget(v.target);
      if (!t.ok) ctx.addIssue({ code: 'custom', path: ['target'], message: t.message });
      else if (t.value.mode === 'api-key' && !v.secretRefId) {
        ctx.addIssue({ code: 'custom', path: ['secretRefId'], message: 'api-key mode needs a stored secret' });
      }
    } else if (v.kind === 'claude-code') {
      const t = parseClaudeCodeTarget(v.target);
      if (!t.ok) ctx.addIssue({ code: 'custom', path: ['target'], message: t.message });
    } else if (!GradioTarget.safeParse(v.target).success) {
      ctx.addIssue({ code: 'custom', path: ['target'], message: 'Expected owner/space or an https URL' });
    }
  });

export const Provider = z
  .object({
    id: z.string().uuid(),
    label: z.string(),
    kind: ProviderKind,
    target: z.string(),
    secretRefId: z.string().uuid().nullable(),
    billing: Billing,
    privacy: Privacy,
    latencyMs: z.union([z.number().int().positive(), z.literal('unknown')]),
    enabled: z.boolean(),
    capabilities: ProviderCapabilities,
    /** Shown before use when the provider can spend the user's own quota or credits. */
    quotaNotice: z.string().nullable(),
    createdAt: z.number(),
  })
  .strict();

export const ProviderIdRequest = z.object({ id: z.string().uuid() }).strict();

export const BillingCeiling = z.enum(['free', 'quota', 'paid']);
export const PrivacyCeiling = z.enum(['local-only', 'no-public', 'any']);

export const RouteRequest = z
  .object({
    prompt: z.string().max(20_000),
    /** Manual class override. When set, the prompt is not classified. */
    taskClass: TaskClass.optional(),
    /** Manual provider override. It still cannot cross the privacy or billing boundary. */
    providerId: z.string().uuid().optional(),
    privacyCeiling: PrivacyCeiling.default('no-public'),
    billingCeiling: BillingCeiling.default('free'),
    /** Reject providers slower than this; providers with unknown latency are excluded when set. */
    maxLatencyMs: z.number().int().positive().optional(),
    require: z.array(CapabilityKey).max(CAPABILITY_KEYS.length).default([]),
  })
  .strict();

export const RouteDecision = z
  .object({
    taskClass: TaskClass,
    classifiedBy: z.enum(['auto', 'manual']),
    classificationReason: z.string(),
    selectedProviderId: z.string().nullable(),
    selectedLabel: z.string().nullable(),
    isManualOverride: z.boolean(),
    reason: z.string(),
    /** Eligible providers after the selected one, in preference order (all inside the approved boundaries). */
    fallbacks: z.array(z.string()),
    excluded: z.array(z.object({ providerId: z.string(), label: z.string(), reason: z.string() }).strict()),
    warnings: z.array(z.string()),
    /** Orbyte chose among its own providers; a Space's internal routing is not visible to or controlled by Orbyte. */
    routedBy: z.literal('orbyte'),
  })
  .strict();

export type Provider = z.infer<typeof Provider>;
export type ProviderInput = z.input<typeof ProviderInput>;
export type CapabilityKey = z.infer<typeof CapabilityKey>;
export type ProviderCapabilities = z.infer<typeof ProviderCapabilities>;
export type RouteRequest = z.input<typeof RouteRequest>;
export type RouteDecision = z.infer<typeof RouteDecision>;
export type TaskClass = z.infer<typeof TaskClass>;
