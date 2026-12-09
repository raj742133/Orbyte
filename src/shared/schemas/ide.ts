// IDE bridge (Claude Code in Orbyte's terminal connects to Orbyte as its IDE). Renderer <-> main shapes only; the
// WebSocket/MCP side is validated in src/main/ide-bridge/protocol.ts. Paths here are workspace-relative, like the rest
// of the renderer API: main maps them to absolute paths itself.
import { z } from 'zod';
import { RelPath } from './editor';

const ProjectId = z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/);

export const IdeStatus = z
  .object({
    /** The Settings switch. */
    enabled: z.boolean(),
    /** Loopback port while the server runs; null when off or not started. */
    port: z.number().int().min(1).max(65535).nullable(),
    /** Authenticated Claude Code connections right now. */
    clients: z.number().int().min(0).max(64),
    /** Why the bridge is not running, when it should be. Plain text. */
    error: z.string().max(300).nullable(),
  })
  .strict();
export type IdeStatus = z.infer<typeof IdeStatus>;

/** The editor's open file and selected lines (1-based, inclusive), sent to connected Claude Code sessions. */
export const IdeSelectionRequest = z
  .object({
    projectId: ProjectId,
    path: RelPath,
    startLine: z.number().int().min(1).max(1_000_000).optional(),
    endLine: z.number().int().min(1).max(1_000_000).optional(),
  })
  .strict()
  .refine((r) => (r.startLine === undefined) === (r.endLine === undefined) && (r.endLine === undefined || r.endLine >= r.startLine!), { message: 'Give both lines, end at or after start' });
export type IdeSelectionRequest = z.infer<typeof IdeSelectionRequest>;

export const IdeSent = z.object({ sent: z.number().int().min(0).max(64) }).strict();

/** One openDiff from Claude Code waiting for Accept / Reject in Orbyte. */
export const IdeDiffInfo = z
  .object({
    id: z.string().uuid(),
    projectId: ProjectId,
    path: z.string().min(1).max(1024),
    /** The CLI's tab name; untrusted plain text. */
    tabName: z.string().max(200),
    isNew: z.boolean(),
  })
  .strict();
export type IdeDiffInfo = z.infer<typeof IdeDiffInfo>;

/** Main -> renderer `ide:diff`: a proposal appeared, or it is gone (decided here, answered in the terminal, or the CLI left). */
export const IdeDiffEvent = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('open'), diff: IdeDiffInfo }).strict(),
  z.object({ kind: z.literal('close'), id: z.string().uuid(), projectId: ProjectId }).strict(),
]);
export type IdeDiffEvent = z.infer<typeof IdeDiffEvent>;

export const IdeDiffIdRequest = z.object({ id: z.string().uuid() }).strict();
export const IdeDiffDecideRequest = z
  .object({
    id: z.string().uuid(),
    decision: z.enum(['accept', 'reject']),
    /** With accept: only these change blocks (0-based, shared/diff-blocks numbering) are kept; the rest keep the old lines. */
    keep: z.array(z.number().int().min(0).max(10_000)).min(1).max(10_000).optional(),
  })
  .strict();
export type IdeDiffDecideRequest = z.infer<typeof IdeDiffDecideRequest>;
