import { z } from 'zod';

/** Workspace-relative, '/'-separated. Main re-validates every segment (fs-policy.ts); this is only a shape check. */
export const RelPath = z.string().max(1024);

export const WorkspaceInfo = z.object({ name: z.string(), root: z.string() }).strict().nullable();

export const EntryKind = z.enum(['file', 'dir', 'link', 'other']);
export const DirEntry = z.object({ name: z.string(), path: z.string(), kind: EntryKind }).strict();
export const ListRequest = z.object({ path: RelPath }).strict();
export const ListResult = z.object({ entries: z.array(DirEntry), truncated: z.boolean() }).strict();

export const Encoding = z.enum(['utf8', 'utf8bom', 'utf16le']);
export const Eol = z.enum(['lf', 'crlf']);
export const ReadRequest = z.object({ path: RelPath }).strict();
export const FileContent = z
  .object({ path: z.string(), content: z.string(), encoding: Encoding, eol: Eol, hash: z.string(), size: z.number() })
  .strict();

export const WriteRequest = z
  .object({
    path: RelPath,
    content: z.string(),
    /** sha256 of the bytes the editor loaded; null means "create, must not exist". */
    expectedHash: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  })
  .strict();
export const PathRequest = z.object({ path: RelPath }).strict();
export const RenameRequest = z.object({ from: RelPath, to: RelPath }).strict();
export const OkResult = z.object({ ok: z.literal(true) }).strict();

export const FilesResult = z.object({ files: z.array(z.string()), truncated: z.boolean() }).strict();
export const SearchRequest = z
  .object({ query: z.string().min(1).max(200), caseSensitive: z.boolean().optional() })
  .strict();
export const SearchMatch = z.object({ path: z.string(), line: z.number(), text: z.string() }).strict();
export const SearchResult = z.object({ matches: z.array(SearchMatch), truncated: z.boolean() }).strict();

export const WriteResult = z.object({ hash: z.string(), size: z.number() }).strict();

export const GitFileStatus = z.object({ path: z.string(), index: z.string(), worktree: z.string() }).strict();
export const GitStatus = z
  .object({ isRepo: z.boolean(), branch: z.string().nullable(), files: z.array(GitFileStatus) })
  .strict();
export const GitDiffRequest = z.object({ path: RelPath, staged: z.boolean().optional() }).strict();
export const GitPathsRequest = z.object({ paths: z.array(RelPath).min(1).max(500) }).strict();
export const GitCommitRequest = z.object({ message: z.string().trim().min(1).max(4000) }).strict();
export const GitDiff = z.object({ path: z.string(), diff: z.string(), truncated: z.boolean() }).strict();

export type WorkspaceInfo = z.infer<typeof WorkspaceInfo>;
export type DirEntry = z.infer<typeof DirEntry>;
export type ListResult = z.infer<typeof ListResult>;
export type SearchResult = z.infer<typeof SearchResult>;
export type Encoding = z.infer<typeof Encoding>;
export type Eol = z.infer<typeof Eol>;
export type FileContent = z.infer<typeof FileContent>;
export type WriteRequest = z.infer<typeof WriteRequest>;
export type WriteResult = z.infer<typeof WriteResult>;
export type GitStatus = z.infer<typeof GitStatus>;
export type GitDiff = z.infer<typeof GitDiff>;
