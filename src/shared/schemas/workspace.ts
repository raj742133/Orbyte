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
    content: z.string().max(1_000_000),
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

// G1 (docs/PROPOSAL_github_version_control.md): branches, sync, discard, amend and undo.
/** Branch names are vetted again in main with `git check-ref-format`. */
export const BranchName = z.string().trim().min(1).max(200).refine((n) => !n.startsWith('-') && ![...n].some((c) => c.charCodeAt(0) <= 32 || c.charCodeAt(0) === 127 || '~^:?*[\\'.includes(c)), 'Invalid branch name');
export const GitRemote = z.object({ name: z.string(), url: z.string() }).strict();
export const GitInfo = z
  .object({
    isRepo: z.boolean(),
    branch: z.string().nullable(),
    upstream: z.string().nullable(),
    ahead: z.number().int(),
    behind: z.number().int(),
    hasCommits: z.boolean(),
    remotes: z.array(GitRemote),
  })
  .strict();
export const GitBranch = z.object({ name: z.string(), current: z.boolean(), remote: z.boolean() }).strict();
export const GitBranches = z.object({ branches: z.array(GitBranch) }).strict();
export const GitBranchRequest = z.object({ name: BranchName }).strict();
export const GitAmendRequest = z.object({ message: z.string().trim().min(1).max(4000).optional() }).strict();
export const GitSyncResult = z.object({ ok: z.literal(true), summary: z.string() }).strict();
export const GitDiscardResult = z.object({ ok: z.literal(true), discarded: z.number().int(), cancelled: z.boolean() }).strict();

// G4: history, stash, conflicts.
export const GitCommit = z.object({ hash: z.string(), short: z.string(), author: z.string(), date: z.string(), subject: z.string() }).strict();
export const GitLog = z.object({ commits: z.array(GitCommit) }).strict();
export const GitLogRequest = z.object({ limit: z.number().int().min(1).max(200).optional(), sinceDefault: z.boolean().optional() }).strict();
export const GitBlame = z.object({ hash: z.string(), short: z.string(), author: z.string(), date: z.string(), summary: z.string(), uncommitted: z.boolean() }).strict();
export const GitBlameRequest = z.object({ path: z.string().max(1024), line: z.number().int().min(1).max(10_000_000) }).strict();
export const GitGraphCommit = z.object({ hash: z.string(), short: z.string(), parents: z.array(z.string()).max(64), author: z.string(), date: z.string(), refs: z.array(z.string()).max(20), subject: z.string() }).strict();
export const GitGraph = z.object({ commits: z.array(GitGraphCommit).max(1000) }).strict();
export const GitGraphRequest = z.object({ limit: z.number().int().min(1).max(1000).optional() }).strict();
export const GitCommitDetail = z.object({ hash: z.string(), diff: z.string(), truncated: z.boolean() }).strict();
export const GitShowRequest = z.object({ hash: z.string().regex(/^[0-9a-f]{7,40}$/) }).strict();
export const GitStash = z.object({ index: z.number().int(), message: z.string() }).strict();
export const GitStashes = z.object({ stashes: z.array(GitStash) }).strict();
export const GitStashPushRequest = z.object({ message: z.string().trim().min(1).max(200).optional() }).strict();
export const GitStashIndexRequest = z.object({ index: z.number().int().min(0).max(99) }).strict();
export const GitStashDropResult = z.object({ ok: z.literal(true), cancelled: z.boolean() }).strict();
export const GitResolveRequest = z.object({ path: z.string().min(1).max(1024), side: z.enum(['ours', 'theirs']) }).strict();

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
export type GitInfo = z.infer<typeof GitInfo>;
export type GitBranch = z.infer<typeof GitBranch>;
export type GitCommit = z.infer<typeof GitCommit>;
export type GitCommitDetail = z.infer<typeof GitCommitDetail>;
export type GitBlame = z.infer<typeof GitBlame>;
export type GitGraphCommit = z.infer<typeof GitGraphCommit>;
export type GitStash = z.infer<typeof GitStash>;
