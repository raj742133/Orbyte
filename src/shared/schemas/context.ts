// OUC-1 contracts: project memory files, manifest, proposals and IPC payloads. Strict everywhere.
import { z } from 'zod';

export const CONTEXT_DIR = '.orbyte/context';
export const CONTEXT_FILES = ['PROJECT.md', 'DECISIONS.md', 'STATE.md'] as const;
export const ContextFileName = z.enum(CONTEXT_FILES);
export type ContextFileName = z.infer<typeof ContextFileName>;

/** Character budgets (a heuristic, not tokens). */
export const FILE_BUDGETS = { 'PROJECT.md': 6000, 'DECISIONS.md': 12000, 'STATE.md': 4000 } as const;
export const DIGEST_BUDGET = 8000;
export const DIGEST_BUDGET_ANTIGRAVITY = 6000;
export const MAX_CONTENT_BYTES = 64 * 1024;
export const HANDOFF_EXCERPT_MAX = 1200;
export const SNAPSHOTS_PER_FILE = 20;
export const PROPOSAL_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

/** Hash-free: approval state is never read from the repository. */
export const ContextManifest = z
  .object({
    schemaVersion: z.literal(1),
    projectId: z.string().uuid(),
    files: z.array(ContextFileName).min(1).max(3),
    budgets: z.object({ 'PROJECT.md': z.number().int().positive().max(20000), 'STATE.md': z.number().int().positive().max(20000), digest: z.number().int().positive().max(20000) }).strict(),
  })
  .strict();
export type ContextManifest = z.infer<typeof ContextManifest>;

export const FileState = z.enum(['approved', 'changed-outside', 'missing']);
export type FileState = z.infer<typeof FileState>;

export const ContextFileStatus = z
  .object({ name: ContextFileName, state: FileState, chars: z.number().int().min(0), overBudget: z.boolean() })
  .strict();

export const ContextStatus = z
  .object({
    /** 'none' = never set up; 'disabled' = switched off by the user; 'invalid' = manifest unreadable; 'on' = in use. */
    mode: z.enum(['none', 'on', 'disabled', 'invalid']),
    projectId: z.string().nullable(),
    message: z.string().nullable(),
    files: z.array(ContextFileStatus),
    pending: z.number().int().min(0),
    /** Root files (CLAUDE.md / AGENTS.md) that changed since PROJECT.md was imported from them. */
    sourceDrift: z.array(z.string()).optional(),
  })
  .strict();
export type ContextStatus = z.infer<typeof ContextStatus>;

export const ProposalState = z.enum(['pending', 'approved', 'applied', 'rejected', 'expired', 'failed']);
export const ProposalSource = z.enum(['user', 'model', 'external', 'restore', 'setup', 'observed']);

export const ContextProposal = z
  .object({
    id: z.string().min(1),
    file: ContextFileName,
    baseSha: z.string().nullable(),
    newSha: z.string(),
    /** Redacted before it is stored or shown. */
    content: z.string(),
    /** Unified-style diff of base to new, for review. */
    diff: z.string(),
    source: ProposalSource,
    redacted: z.boolean(),
    state: ProposalState,
    createdAt: z.number(),
    decidedAt: z.number().nullable(),
    note: z.string().nullable(),
  })
  .strict();
export type ContextProposal = z.infer<typeof ContextProposal>;

export const ContextReadResult = z
  .object({
    name: ContextFileName,
    content: z.string(),
    sha256: z.string().nullable(),
    state: FileState,
    /** Last approved text when the file on disk differs; this is what runs receive. */
    approvedContent: z.string().nullable(),
  })
  .strict();
export type ContextReadResult = z.infer<typeof ContextReadResult>;

export const ContextHistoryEntry = z.object({ sha256: z.string(), approvedAt: z.number(), source: z.string(), current: z.boolean() }).strict();

export const ContextFileRequest = z.object({ file: ContextFileName }).strict();
export const ContextInitRequest = z.object({ seedFromExisting: z.boolean().optional(), refreshFromExisting: z.boolean().optional() }).strict();
export const ContextProposeRequest = z
  .object({
    file: ContextFileName,
    content: z.string().max(MAX_CONTENT_BYTES),
    /** Hash of the file when the editor loaded it; null = the file did not exist. */
    baseSha: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
    source: z.enum(['user', 'external']),
  })
  .strict();
export const ContextDecideRequest = z
  .object({ proposalId: z.string().min(1).max(100), decision: z.enum(['approve', 'reject']), editedContent: z.string().max(MAX_CONTENT_BYTES).optional() })
  .strict();
export const ContextRestoreRequest = z.object({ file: ContextFileName, sha256: z.string().regex(/^[0-9a-f]{64}$/) }).strict();
export const ContextDeleteRequest = z.object({ confirm: z.literal(true) }).strict();
export const ContextProposalsResult = z.object({ proposals: z.array(ContextProposal) }).strict();

export const ContextPart = z.object({ name: z.string(), sha256: z.string().nullable(), chars: z.number().int().min(0) }).strict();
/** What a run is given, for the "Context sent" disclosure. */
export const ContextInjection = z
  .object({
    text: z.string(),
    parts: z.array(ContextPart),
    dropped: z.array(z.string()),
    flags: z.array(z.string()),
    blocked: z.string().nullable(),
    handoffFrom: z.string().nullable(),
    budget: z.number().int(),
  })
  .strict();
export type ContextInjection = z.infer<typeof ContextInjection>;

export const ContextPreviewRequest = z.object({ providerKind: z.string().max(40).optional() }).strict();

export type ContextProposalSource = z.infer<typeof ProposalSource>;

// OUC-2: projection of approved memory into the user's own AGENTS.md / CLAUDE.md.
export const ProjectionTarget = z.enum(['agents', 'claude']);
export const ProjectionItem = z
  .object({
    target: ProjectionTarget,
    path: z.string(),
    mode: z.enum(['create', 'append', 'replace', 'noop', 'none']),
    beforeSha: z.string().nullable(),
    diff: z.string(),
    conflict: z.string().nullable(),
  })
  .strict();
export const ProjectionPlan = z
  .object({ items: z.array(ProjectionItem), verified: z.record(z.string(), z.object({ cliVersion: z.string(), checkedOn: z.string() }).strict()) })
  .strict();
export const ProjectionApplyRequest = z.object({ target: ProjectionTarget, beforeSha: z.string().regex(/^[0-9a-f]{64}$/).nullable() }).strict();
export type ProjectionPlan = z.infer<typeof ProjectionPlan>;

export const InboxResult = z.object({ proposal: ContextProposal.nullable() }).strict();
/** context:importOthers: the instruction files found (AGENTS.md, CLAUDE.md, GEMINI.md, Copilot, Cursor, Windsurf) and the proposal, if anything changed. */
export const ImportOthersResult = z.object({ proposal: ContextProposal.nullable(), sources: z.array(z.string().max(200)).max(20) }).strict();
export const OutsideChanges = z.object({ changed: z.number().int().min(0), since: z.number().nullable(), truncated: z.boolean() }).strict();

export const DraftInfoRequest = z.object({ providerId: z.string().min(1) }).strict();
export const DraftInfo = z.object({ label: z.string(), billing: z.string(), kind: z.string(), note: z.string() }).strict();
export const DraftRunRequest = z.object({ providerId: z.string().min(1), confirm: z.literal(true) }).strict();

export const HookStatus = z.object({ settingsPath: z.string(), installed: z.boolean(), after: z.string().nullable(), beforeSha: z.string().nullable(), conflict: z.string().nullable() }).strict();
export const HookInstallRequest = z.object({ beforeSha: z.string().regex(/^[0-9a-f]{64}$/).nullable(), confirm: z.literal(true) }).strict();
export const HookUninstallResult = z.object({ restored: z.enum(['exact', 'entry-only', 'nothing']) }).strict();
