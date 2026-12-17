// The single IPC contract table (ARCHITECTURE §3).
import { z } from 'zod';
import { ScmDraftOutcome, ScmDraftRequest } from '../schemas/scm';
import { GithubRepos, GithubListRequest, GithubOpenUrlRequest, GithubOpenUrlResult, GithubCreatePullRequest, GithubIssues, GithubPulls, GithubCloneRequest, GithubCloneResult, GithubPublishCheck, GithubPublishRequest, GithubPublishResult, GithubState } from '../schemas/github';
import { NotionAddRequest, NotionAdded, NotionConnectRequest, NotionLinkRequest, NotionSetDone, NotionStatus, NotionSyncRequest, NotionSyncResult, NotionToday, NotionTodayRequest } from '../schemas/notion';
import { AppInfo, SecretRef, SecretStoreRequest, Settings, SettingsPatch } from '../schemas/app';
import {
  FileContent,
  GitAmendRequest,
  GitBranchRequest,
  GitBranches,
  GitDiff,
  GitDiscardResult,
  GitLog,
  GitLogRequest,
  GitCommitDetail,
  GitShowRequest,
  GitBlame,
  GitBlameRequest,
  GitGraph,
  GitGraphRequest,
  GitStashes,
  GitStashPushRequest,
  GitStashIndexRequest,
  GitStashDropResult,
  GitResolveRequest,
  GitInfo,
  GitSyncResult,
  GitCommitRequest,
  GitDiffRequest,
  GitPathsRequest,
  GitStatus,
  ListRequest,
  ListResult,
  FilesResult,
  OkResult,
  SearchRequest,
  SearchResult,
  PathRequest,
  ReadRequest,
  RenameRequest,
  WorkspaceInfo,
  WriteRequest,
  WriteResult,
} from '../schemas/workspace';
import {
  TerminalCreateRequest,
  TerminalIdRequest,
  TerminalInfo,
  TerminalKillResult,
  TerminalResizeRequest,
  TerminalWriteRequest,
} from '../schemas/terminal';
import { Provider, ProviderIdRequest, ProviderInput, RouteDecision, RouteRequest } from '../schemas/providers';
import { AgentEvent, ApprovalDecisionRequest, ApprovalPreview, ApprovalPreviewRequest, PatchArtifact, TaskExport, TaskCancelResult, TaskCompactRequest, TaskCompactResult, TaskEffort, TaskForkRequest, TaskIdRequest, TaskRun, TaskRunRequest, TaskUndoResult } from '../schemas/agent';
import { BrowserReadRequest, BrowserReadResult } from '../schemas/browser';
import { WebBounds, WebClear, WebEmpty, WebGo, WebNav, WebState, WebTabAction } from '../schemas/web';
import { ChromeEmpty, ChromeGo, ChromeInput, ChromeNav, ChromeOpen, ChromeState, ChromeTab } from '../schemas/chrome';
import { VoiceAudio, VoiceEmpty, VoiceStatus } from '../schemas/voice';
import { PreviewDevice, PreviewDevtools, PreviewEmpty, PreviewFind, PreviewGo, PreviewInspect, PreviewInspectResult, PreviewNav, PreviewOpen, PreviewFullscreen, PreviewShot, PreviewStatus, PreviewTab, PreviewZoom } from '../schemas/preview';
import { ProofCheckId, ProofHistoryRequest, ProofResult, ProofRunRequest, ProofShots, ProofShotsRequest } from '../schemas/proof';
import { MissionApplyResult, MissionCheckRequest, MissionCheckResult, MissionDiscardResult, MissionIdRequest, MissionList, MissionPlan, MissionNodeRef, MissionReview, MissionRouteRequest, MissionRouteResult, MissionSetNodeAgentRequest, MissionStarted, MissionStartRequest, MissionStatus } from '../schemas/mission';
import { LocalSkillList, ClaudeItemList, ClaudeItemText, ClaudeToggles, ClaudeTogglesChange, SkillInspectRequest, SkillInstallRequest, SkillList, SkillPreview, SkillRef, SkillSetEnabledRequest } from '../schemas/skills';
import { ContextDecideRequest, ContextDeleteRequest, ContextFileRequest, ContextHistoryEntry, ContextInitRequest, ContextInjection, ContextPreviewRequest, ContextProposal, ContextProposalsResult, ContextProposeRequest, ContextReadResult, ContextRestoreRequest, ContextStatus, HookInstallRequest, HookStatus, HookUninstallResult, DraftInfo, DraftInfoRequest, DraftRunRequest, ImportOthersResult, InboxResult, OutsideChanges, ProjectionApplyRequest, ProjectionItem, ProjectionPlan } from '../schemas/context';
import { IdeDiffDecideRequest, IdeDiffIdRequest, IdeDiffInfo, IdeSelectionRequest, IdeSent, IdeStatus } from '../schemas/ide';
import type { Channel } from './channels';

/** read: allowed in safe mode. write: blocked in safe mode. */
export type Permission = 'read' | 'write';

import { ProjectSummary } from '../schemas/projects';
const NoArgs = z.undefined();
const DockerItem = z.object({ id: z.string(), name: z.string(), image: z.string(), state: z.string(), status: z.string() }).strict();
const LintResult = z
  .object({
    available: z.boolean(),
    error: z.string().max(300).optional(),
    problems: z.array(z.object({ line: z.number().int(), column: z.number().int(), endLine: z.number().int(), endColumn: z.number().int(), severity: z.union([z.literal(1), z.literal(2)]), message: z.string().max(500), ruleId: z.string().max(100).nullable() }).strict()).max(500),
  })
  .strict();
const StorageArea = z.object({ id: z.string().max(40), label: z.string().max(80), detail: z.string().max(200), bytes: z.number().nonnegative(), cleanable: z.boolean() }).strict();
const StorageAreas = z.array(StorageArea).max(20);
const AgyTestToolsStatus = z.object({ available: z.boolean(), enabled: z.boolean() }).strict();
const QuotaWindow = z.object({ used: z.number().min(0).max(1), resetsAt: z.number().int().nonnegative().optional() }).strict();
/** Antigravity's account quota as reported by `agy usage`. used is 0..1 (the CLI reports what remains), resetsAt epoch seconds. */
const AgyQuota = z.object({ available: z.boolean(), fiveHour: QuotaWindow.optional(), sevenDay: QuotaWindow.optional(), message: z.string().max(300).optional() }).strict();

/** Which open project a scoped call is for. Omitted means the default project (single-project behaviour). */
/** Runs, tokens and time for a period (usage:history). */
const UsageTally = z.object({ runs: z.number().int(), failed: z.number().int(), inputTokens: z.number(), outputTokens: z.number(), durationMs: z.number().int() }).strict();

export const ProjectId = z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/);
/** A project-scoped request: the channel's own fields plus an optional projectId. */
const scoped = <S extends z.core.$ZodShape>(schema: z.ZodObject<S, z.core.$strict>) => schema.extend({ projectId: ProjectId.optional() });
/** Same for channels that take no arguments: the argument may now be `{ projectId }`. */
const scopedNone = z.object({ projectId: ProjectId.optional() }).strict().optional();

/** What each agent CLI can run for the signed-in account (providers:catalog). source: cli = listed by the CLI, built-in = Orbyte's list. */
const CatalogModel = z.object({ id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/), label: z.string().max(80), efforts: z.array(TaskEffort).max(5) }).strict();
export const AgentCatalogEntry = z
  .object({
    kind: z.enum(['claude-code', 'agent-cli']),
    installed: z.boolean(),
    signedIn: z.boolean().nullable(),
    plan: z.string().max(40).nullable(),
    models: z.array(CatalogModel).max(40),
    source: z.enum(['cli', 'built-in', 'none']),
    note: z.string().max(300).nullable(),
  })
  .strict();
export type AgentCatalogEntry = z.infer<typeof AgentCatalogEntry>;
export const AgentCatalog = z.object({ agents: z.array(AgentCatalogEntry).max(8) }).strict();
export type AgentCatalog = z.infer<typeof AgentCatalog>;
const CliStatus = z.object({ installed: z.boolean(), version: z.string().max(40).nullable(), signedIn: z.boolean().nullable() }).strict();

export const CONTRACT = {
  'app:getInfo': { request: NoArgs, response: AppInfo, permission: 'read' },
  'app:attention': { request: z.object({ waiting: z.number().int().min(0).max(999), done: z.number().int().min(0).max(999), failed: z.number().int().min(0).max(999) }).strict(), response: z.object({ ok: z.boolean() }).strict(), permission: 'write' },
  'app:setTranslucent': { request: z.object({ on: z.boolean() }).strict(), response: z.object({ applied: z.boolean() }).strict(), permission: 'write' },
  // Window buttons the app draws itself when the OS draws none (AppInfo.windowControls; the Tauri build).
  'app:window': { request: z.object({ action: z.enum(['minimize', 'toggleMaximize', 'close']) }).strict(), response: z.object({ ok: z.boolean() }).strict(), permission: 'write' },
  'app:prepareUpdate': { request: NoArgs, response: z.object({ ready: z.boolean(), version: z.string().max(40).nullable(), note: z.string().max(300) }).strict(), permission: 'write' },
  'app:installUpdate': { request: NoArgs, response: z.object({ started: z.boolean(), note: z.string().max(300) }).strict(), permission: 'write' },
  'app:checkTools': { request: NoArgs, response: z.object({ claude: z.boolean(), agy: z.boolean(), git: z.boolean() }).strict(), permission: 'read' },
  // Onboarding: installed / version / signed in for claude and agy (fixed argv, read-only; no email or account data returned).
  'app:toolStatus': { request: NoArgs, response: z.object({ claude: CliStatus, agy: CliStatus, git: z.object({ installed: z.boolean(), version: z.string().max(40).nullable(), userName: z.boolean().nullable().optional(), userEmail: z.boolean().nullable().optional() }).strict() }).strict(), permission: 'read' },
  // Opens one of a fixed set of vendor install pages in the system browser (no URL comes from the renderer).
  'app:openDocs': { request: z.object({ page: z.enum(['claude-setup', 'agy-cli']) }).strict(), response: z.object({ opened: z.boolean() }).strict(), permission: 'read' },
  'app:diagnostics': { request: z.object({ renderer: z.array(z.string().max(2000)).max(50) }).strict(), response: z.object({ text: z.string() }).strict(), permission: 'read' },
  'app:checkUpdate': { request: NoArgs, response: z.object({ current: z.string(), latest: z.string().nullable(), newer: z.boolean(), url: z.string().nullable(), note: z.string().nullable() }).strict(), permission: 'read' },
  'projects:list': { request: NoArgs, response: z.array(ProjectSummary), permission: 'read' },
  'projects:open': { request: NoArgs, response: ProjectSummary, permission: 'write' },
  'projects:close': { request: z.object({ id: ProjectId }).strict(), response: z.object({ closed: z.boolean() }).strict(), permission: 'write' },
  'settings:get': { request: NoArgs, response: Settings, permission: 'read' },
  'settings:update': { request: SettingsPatch, response: Settings, permission: 'write' },
  'secrets:status': { request: NoArgs, response: z.object({ available: z.boolean() }).strict(), permission: 'read' },
  'secrets:list': { request: NoArgs, response: z.array(SecretRef), permission: 'read' },
  'secrets:store': { request: SecretStoreRequest, response: SecretRef, permission: 'write' },
  'secrets:delete': {
    request: z.object({ id: z.string().uuid() }).strict(),
    response: z.object({ deleted: z.boolean() }).strict(),
    permission: 'write',
  },
  // G2: GitHub sign-in. Only the user code and login cross IPC; the token stays in main.
  'github:status': { request: NoArgs, response: GithubState, permission: 'read' },
  'github:signIn': { request: NoArgs, response: GithubState, permission: 'write' },
  'github:cancelSignIn': { request: NoArgs, response: GithubState, permission: 'write' },
  'github:signOut': { request: NoArgs, response: GithubState, permission: 'write' },
  // Publish creates a repo on GitHub: main shows a native confirmation first; the token never reaches the renderer.
  'github:publishCheck': { request: scopedNone, response: GithubPublishCheck, permission: 'read' },
  'github:clone': { request: GithubCloneRequest, response: GithubCloneResult, permission: 'write' },
  // Optional Notion to-do sync. The integration token goes in once via connect and never comes back; status is name only.
  'notion:status': { request: scopedNone, response: NotionStatus, permission: 'read' },
  'notion:connect': { request: NotionConnectRequest, response: NotionStatus, permission: 'write' },
  'notion:disconnect': { request: NoArgs, response: NotionStatus, permission: 'write' },
  'notion:link': { request: scoped(NotionLinkRequest), response: NotionStatus, permission: 'write' },
  'notion:unlink': { request: scopedNone, response: NotionStatus, permission: 'write' },
  'notion:today': { request: scoped(NotionTodayRequest), response: NotionToday, permission: 'read' },
  'notion:setDone': { request: scoped(NotionSetDone), response: z.object({ saved: z.boolean() }).strict(), permission: 'write' },
  'notion:add': { request: scoped(NotionAddRequest), response: NotionAdded, permission: 'write' },
  'notion:sync': { request: scoped(NotionSyncRequest), response: NotionSyncResult, permission: 'write' },
  'github:pulls': { request: scoped(GithubListRequest).optional(), response: GithubPulls, permission: 'read' },
  'github:issues': { request: scoped(GithubListRequest).optional(), response: GithubIssues, permission: 'read' },
  'github:repos': { request: NoArgs, response: GithubRepos, permission: 'read' },
  'github:openUrl': { request: GithubOpenUrlRequest, response: GithubOpenUrlResult, permission: 'write' },
  'github:createPull': { request: scoped(GithubCreatePullRequest), response: GithubPublishResult, permission: 'write' },
  'github:publish': { request: scoped(GithubPublishRequest), response: GithubPublishResult, permission: 'write' },
  // Opening a folder only reads; the root comes from the native picker in main, never from the renderer.
  'workspace:open': { request: scopedNone, response: WorkspaceInfo, permission: 'read' },
  'workspace:current': { request: scopedNone, response: WorkspaceInfo, permission: 'read' },
  'workspace:list': { request: scoped(ListRequest), response: ListResult, permission: 'read' },
  'workspace:read': { request: scoped(ReadRequest), response: FileContent, permission: 'read' },
  // Raw bytes for the file viewers (images, Office files). Same path policy as read; 25 MB cap (~34 MB of base64).
  'workspace:readBinary': { request: scoped(ReadRequest), response: z.object({ path: z.string(), base64: z.string().max(36_000_000), size: z.number() }).strict(), permission: 'read' },
  'workspace:write': { request: scoped(WriteRequest), response: WriteResult, permission: 'write' },
  // Folder and path operations are writes (blocked in safe mode). Delete moves to the OS trash, never a hard delete.
  'workspace:mkdir': { request: scoped(PathRequest), response: OkResult, permission: 'write' },
  'workspace:rename': { request: scoped(RenameRequest), response: OkResult, permission: 'write' },
  'workspace:delete': { request: scoped(PathRequest), response: OkResult, permission: 'write' },
  'workspace:reveal': { request: scoped(PathRequest), response: OkResult, permission: 'read' },
  'workspace:files': { request: scopedNone, response: FilesResult, permission: 'read' },
  'workspace:search': { request: scoped(SearchRequest), response: SearchResult, permission: 'read' },
  'git:status': { request: scopedNone, response: GitStatus, permission: 'read' },
  'git:diff': { request: scoped(GitDiffRequest), response: GitDiff, permission: 'read' },
  'git:stage': { request: scoped(GitPathsRequest), response: OkResult, permission: 'write' },
  'git:unstage': { request: scoped(GitPathsRequest), response: OkResult, permission: 'write' },
  'git:commit': { request: scoped(GitCommitRequest), response: OkResult, permission: 'write' },
  'git:info': { request: scopedNone, response: GitInfo, permission: 'read' },
  'git:branches': { request: scopedNone, response: GitBranches, permission: 'read' },
  'git:checkout': { request: scoped(GitBranchRequest), response: OkResult, permission: 'write' },
  'git:createBranch': { request: scoped(GitBranchRequest), response: OkResult, permission: 'write' },
  // Network operations: user-initiated only. Hooks are disabled, no force, pull is fast-forward only.
  'git:fetch': { request: scopedNone, response: GitSyncResult, permission: 'write' },
  'git:pull': { request: scopedNone, response: GitSyncResult, permission: 'write' },
  'git:push': { request: scopedNone, response: GitSyncResult, permission: 'write' },
  // Discard asks for a native confirmation in main; untracked files go to the OS trash.
  'git:discard': { request: scoped(GitPathsRequest), response: GitDiscardResult, permission: 'write' },
  'git:amend': { request: scoped(GitAmendRequest), response: OkResult, permission: 'write' },
  'git:undoCommit': { request: scopedNone, response: OkResult, permission: 'write' },
  'git:log': { request: scoped(GitLogRequest), response: GitLog, permission: 'read' },
  'git:show': { request: scoped(GitShowRequest), response: GitCommitDetail, permission: 'read' },
  'git:blame': { request: scoped(GitBlameRequest), response: GitBlame.nullable(), permission: 'read' },
  'git:graph': { request: scoped(GitGraphRequest), response: GitGraph, permission: 'read' },
  'git:stashList': { request: scopedNone, response: GitStashes, permission: 'read' },
  'git:stashPush': { request: scoped(GitStashPushRequest), response: GitSyncResult, permission: 'write' },
  'git:stashPop': { request: scoped(GitStashIndexRequest), response: GitSyncResult, permission: 'write' },
  'git:stashDrop': { request: scoped(GitStashIndexRequest), response: GitStashDropResult, permission: 'write' },
  'git:resolveConflict': { request: scoped(GitResolveRequest), response: OkResult, permission: 'write' },
  // Starting a shell or typing into it runs commands, so both are blocked in safe mode. Resize and kill are not.
  'terminal:create': { request: scoped(TerminalCreateRequest), response: TerminalInfo, permission: 'write' },
  'terminal:write': { request: scoped(TerminalWriteRequest), response: z.null(), permission: 'write' },
  'terminal:resize': { request: scoped(TerminalResizeRequest), response: z.null(), permission: 'read' },
  'terminal:kill': { request: scoped(TerminalIdRequest), response: TerminalKillResult, permission: 'read' },
  // Provider config changes are writes. Routing only computes a decision from stored data, so it is a read.
  'providers:list': { request: NoArgs, response: z.array(Provider), permission: 'read' },
  'providers:add': { request: ProviderInput, response: Provider, permission: 'write' },
  'providers:remove': { request: ProviderIdRequest, response: z.object({ deleted: z.boolean() }).strict(), permission: 'write' },
  'providers:setEnabled': {
    request: z.object({ id: z.string().uuid(), enabled: z.boolean() }).strict(),
    response: Provider,
    permission: 'write',
  },
  'providers:route': { request: RouteRequest, response: RouteDecision, permission: 'read' },
  // Flight Recorder reads are allowed in safe mode (they fail with SAFE_MODE when there is no DB at all).
  'tasks:list': { request: scopedNone, response: z.array(TaskRun), permission: 'read' },
  'usage:history': {
    request: scoped(z.object({ days: z.number().int().min(1).max(90), all: z.boolean().optional() }).strict()),
    response: z.object({ days: z.array(z.object({ day: z.string(), total: UsageTally }).strict()), total: UsageTally, byAgent: z.record(z.string(), UsageTally) }).strict(),
    permission: 'read',
  },
  'tasks:searchExternal': { request: scoped(z.object({ query: z.string().trim().min(2).max(200) }).strict()), response: z.array(z.object({ id: z.string().max(40), title: z.string().max(120), snippet: z.string().max(400) }).strict()).max(10), permission: 'read' },
  'tasks:search': { request: scoped(z.object({ query: z.string().trim().min(2).max(200) }).strict()), response: z.array(z.object({ taskId: z.string(), snippet: z.string() }).strict()), permission: 'read' },
  'tasks:external': { request: scopedNone, response: z.array(z.object({ id: z.string().uuid(), title: z.string().max(100), updatedAt: z.number() }).strict()), permission: 'read' },
  'tasks:fork': { request: scoped(TaskForkRequest), response: TaskRun, permission: 'write' },
  'tasks:events': { request: TaskIdRequest, response: z.array(AgentEvent), permission: 'read' },
  'tasks:export': { request: TaskIdRequest, response: TaskExport, permission: 'read' },
  'tasks:import': { request: scoped(z.object({ data: TaskExport }).strict()), response: TaskRun, permission: 'write' },
  // Deleting history is a write: blocked in safe mode, refused for open tasks.
  'tasks:rename': { request: z.object({ taskId: z.string().min(1).max(200), title: z.string().trim().min(1).max(120) }).strict(), response: TaskRun, permission: 'write' },
  'tasks:delete': { request: TaskIdRequest, response: z.object({ deleted: z.boolean() }).strict(), permission: 'write' },
  // Running a task spawns a provider process and can stage patches, so it is a write (blocked in safe mode).
  'tasks:run': { request: scoped(TaskRunRequest), response: TaskRun, permission: 'write' },
  // Stopping only ever reduces activity, so it stays available.
  // Reverting the agent's applied patches writes files, so it is a write (blocked in safe mode).
  'tasks:undo': { request: scoped(TaskIdRequest.extend({ sinceEventId: z.string().uuid().optional() })), response: TaskUndoResult, permission: 'write' },
  // Compaction runs the chat's provider once (a no-tools summary job) and records the summary, so it is a write.
  'tasks:compact': { request: scoped(TaskCompactRequest), response: TaskCompactResult, permission: 'write' },
  'context:status': { request: scopedNone, response: ContextStatus, permission: 'read' },
  'context:read': { request: scoped(ContextFileRequest), response: ContextReadResult, permission: 'read' },
  'context:proposals': { request: scopedNone, response: ContextProposalsResult, permission: 'read' },
  'context:history': { request: scoped(ContextFileRequest), response: z.object({ entries: z.array(ContextHistoryEntry) }).strict(), permission: 'read' },
  'context:preview': { request: scoped(ContextPreviewRequest), response: ContextInjection, permission: 'read' },
  'context:init': { request: scoped(ContextInitRequest), response: ContextProposalsResult, permission: 'write' },
  'context:propose': { request: scoped(ContextProposeRequest), response: ContextProposal, permission: 'write' },
  'context:decide': { request: scoped(ContextDecideRequest), response: ContextProposal, permission: 'write' },
  'context:restore': { request: scoped(ContextRestoreRequest), response: ContextProposal, permission: 'write' },
  // Mission Control (Phase 9). Starting spawns agent runs in git worktrees, so it is a write; checking and status are reads.
  'missions:check': { request: scoped(MissionCheckRequest), response: MissionCheckResult, permission: 'read' },
  'missions:start': { request: scoped(MissionStartRequest), response: MissionStarted, permission: 'write' },
  'missions:status': { request: scoped(MissionIdRequest), response: MissionStatus, permission: 'read' },
  'missions:cancel': { request: scoped(MissionIdRequest), response: TaskCancelResult, permission: 'read' },
  'missions:list': { request: scopedNone, response: MissionList, permission: 'read' },
  'missions:review': { request: scoped(MissionNodeRef), response: MissionReview, permission: 'read' },
  'missions:apply': { request: scoped(MissionNodeRef), response: MissionApplyResult, permission: 'write' },
  'missions:discard': { request: scoped(MissionIdRequest), response: MissionDiscardResult, permission: 'write' },
  // Where each step would run (provider kind, model, effort, why). Computes from the plan only.
  // An agent splits a goal into phases and returns a plan for review (runs nothing; the reply is validated as a plan).
  'missions:draftPlan': { request: scoped(z.object({ providerId: z.string().uuid(), goal: z.string().trim().min(3).max(4000) }).strict()), response: z.object({ plan: MissionPlan, providerLabel: z.string().max(200) }).strict(), permission: 'write' },
  'missions:route': { request: scoped(MissionRouteRequest), response: MissionRouteResult, permission: 'read' },
  // Changes which agent runs a pending step, or answers a step paused after an Antigravity failure (retry on Claude Code / give up). Starts an agent run, so a write.
  'missions:setNodeAgent': { request: scoped(MissionSetNodeAgentRequest), response: MissionStatus, permission: 'write' },
  'context:disable': { request: scopedNone, response: OkResult, permission: 'write' },
  'context:projectionPlan': { request: scopedNone, response: ProjectionPlan, permission: 'read' },
  'context:projectionApply': { request: scoped(ProjectionApplyRequest), response: ProjectionItem, permission: 'write' },
  'context:projectionRemove': { request: scopedNone, response: ProjectionItem, permission: 'write' },
  // Notes in local/INBOX.md become a pending proposal only; never injected, never auto-approved.
  'context:inboxIngest': { request: scopedNone, response: InboxResult, permission: 'write' },
  'context:importOthers': { request: scopedNone, response: ImportOthersResult, permission: 'write' },
  'context:outside': { request: scopedNone, response: OutsideChanges, permission: 'read' },
  // Cost is shown by draftInfo first; draftRun spends one model turn, only on an explicit click, and yields a proposal.
  'context:draftInfo': { request: scoped(DraftInfoRequest), response: DraftInfo, permission: 'read' },
  'context:draftRun': { request: scoped(DraftRunRequest), response: InboxResult, permission: 'write' },
  // R48: spends one model turn and sends the (redacted, capped) diff to the chosen provider, only on an explicit click; the result is text for the box, never a commit.
  'scm:draftCommit': { request: scoped(ScmDraftRequest), response: ScmDraftOutcome, permission: 'write' },
  'scm:draftCancel': { request: scopedNone, response: z.object({ cancelled: z.boolean() }).strict(), permission: 'write' },
  // Edits the user's own ~/.claude/settings.json: status is a read, install/uninstall are click-only writes.
  'context:hooksStatus': { request: scopedNone, response: HookStatus, permission: 'read' },
  'context:hooksInstall': { request: scoped(HookInstallRequest), response: HookStatus, permission: 'write' },
  'context:hooksUninstall': { request: scopedNone, response: HookUninstallResult, permission: 'write' },
  'context:delete': { request: scoped(ContextDeleteRequest), response: OkResult, permission: 'write' },
  // Runs the project's own scripts (code execution), so it is a write: click-only and blocked in safe mode.
  'proof:run': { request: scoped(ProofRunRequest), response: ProofResult, permission: 'write' },
  // Reads stored results only; nothing runs.
  'proof:history': { request: scoped(ProofHistoryRequest), response: z.array(ProofResult).max(50), permission: 'read' },
  // Reads saved test screenshots only (userData/test-artifacts); nothing runs.
  'proof:shots': { request: scoped(ProofShotsRequest), response: ProofShots, permission: 'read' },
  'skills:list': { request: NoArgs, response: SkillList, permission: 'read' },
  'skills:discover': { request: NoArgs, response: LocalSkillList, permission: 'read' },
  // Claude pane: read-only listing and preview of skills/agents/commands/rules Claude Code loads.
  'skills:config': { request: NoArgs, response: ClaudeItemList, permission: 'read' },
  'skills:writeConfig': { request: z.object({ id: z.string().min(1).max(300), text: z.string().max(64 * 1024) }).strict(), response: z.object({ saved: z.boolean() }).strict(), permission: 'write' },
  'skills:copyConfig': { request: z.object({ id: z.string().min(1).max(300), to: z.enum(['user', 'project']) }).strict(), response: ClaudeItemList, permission: 'write' },
  'skills:createConfig': { request: z.object({ kind: z.enum(['agent', 'command', 'skill', 'rule']), scope: z.enum(['user', 'project']), name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/) }).strict(), response: ClaudeItemList, permission: 'write' },
  // Claude Code plugins on/off (enabledPlugins) and per-skill hide (skillOverrides). The write asks a native confirm and backs up settings.json.
  'skills:toggles': { request: NoArgs, response: ClaudeToggles, permission: 'read' },
  'skills:setToggles': { request: ClaudeTogglesChange, response: ClaudeToggles.extend({ saved: z.boolean() }), permission: 'write' },
  'skills:readConfig': { request: z.object({ id: z.string().min(1).max(300) }).strict(), response: ClaudeItemText, permission: 'read' },
  // Runs `agy usage --json` (fixed argv, the user's own CLI and sign-in). Orbyte never reads that sign-in.
  'providers:catalog': { request: NoArgs, response: AgentCatalog, permission: 'read' },
  'usage:agy': { request: NoArgs, response: AgyQuota, permission: 'read' },
  // Antigravity's browser testing tools (agy-test-tools.ts). Status runs `agy mcp list`; set changes agy's own MCP config
  // (after a native confirm dialog when turning on), so it is a click-only write.
  // Settings > Storage: sizes of fixed userData areas; clean takes area ids only (never paths) and empties the safe ones.
  // ESLint extension: runs the project's own ESLint (project code), so it is a write and blocked in safe mode.
  'lint:eslint': { request: scoped(z.object({ path: z.string().max(1024), text: z.string().max(2_000_000) }).strict()), response: LintResult, permission: 'write' },
  // Tool extensions (dev-tools.ts). Each is a direct user action in its panel; network, Docker and test runs are writes.
  // Copilot extension: the code around the cursor goes to the user's Claude Code provider on Alt+\.
  'ai:complete': { request: scoped(z.object({ path: z.string().max(1024), before: z.string().max(200_000), after: z.string().max(200_000) }).strict()), response: z.object({ text: z.string().max(4000), cancelled: z.boolean() }).strict(), permission: 'write' },
  'ai:completeCancel': { request: scopedNone, response: z.object({ cancelled: z.boolean() }).strict(), permission: 'write' },
  'tools:http': { request: scoped(z.object({ method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']), url: z.string().url().max(8000), headers: z.array(z.object({ name: z.string().max(200), value: z.string().max(8000) }).strict()).max(100), body: z.string().max(5_000_000).optional() }).strict()), response: z.object({ status: z.number(), statusText: z.string(), ms: z.number(), headers: z.array(z.object({ name: z.string(), value: z.string() }).strict()), body: z.string(), size: z.number(), truncated: z.boolean() }).strict(), permission: 'write' },
  'tools:dockerList': { request: scopedNone, response: z.object({ available: z.boolean(), error: z.string().optional(), containers: z.array(DockerItem), images: z.array(DockerItem) }).strict(), permission: 'read' },
  'tools:dockerAct': { request: scoped(z.object({ action: z.enum(['start', 'stop', 'restart', 'logs', 'rm', 'rmi']), id: z.string().max(200) }).strict()), response: z.object({ ok: z.boolean(), output: z.string() }).strict(), permission: 'write' },
  'tools:sql': { request: scoped(z.object({ path: z.string().max(1024), sql: z.string().max(100_000).nullable() }).strict()), response: z.object({ columns: z.array(z.string()), rows: z.array(z.array(z.union([z.string(), z.number(), z.null()]))), truncated: z.boolean(), tables: z.array(z.string()) }).strict(), permission: 'read' },
  'tools:playwright': { request: scoped(z.object({ list: z.boolean(), file: z.string().max(1024).optional(), line: z.number().int().min(1).optional() }).strict()), response: z.object({ available: z.boolean(), error: z.string().optional(), tests: z.array(z.object({ file: z.string(), line: z.number(), title: z.string(), status: z.enum(['passed', 'failed', 'skipped', 'timedOut', 'interrupted']).optional(), error: z.string().optional(), ms: z.number().optional() }).strict()) }).strict(), permission: 'write' },
  'storage:usage': { request: NoArgs, response: StorageAreas, permission: 'read' },
  'storage:clean': { request: z.object({ ids: z.array(z.enum(['testArtifacts', 'updates', 'attachments', 'browserCache'])).min(1).max(4) }).strict(), response: z.object({ freed: z.number().nonnegative(), areas: StorageAreas }).strict(), permission: 'write' },
  'testing:agyStatus': { request: NoArgs, response: AgyTestToolsStatus, permission: 'read' },
  'testing:agySet': { request: z.object({ enabled: z.boolean() }).strict(), response: AgyTestToolsStatus, permission: 'write' },
  // Sends the user's Claude Code sign-in to Anthropic's unofficial usage endpoint (approved by the user), so it is a write: blocked in safe mode.
  'usage:claude': { request: NoArgs, response: AgyQuota, permission: 'write' },
  'skills:inspect': { request: SkillInspectRequest, response: SkillPreview, permission: 'write' },
  'skills:install': { request: SkillInstallRequest, response: SkillList, permission: 'write' },
  'skills:setEnabled': { request: SkillSetEnabledRequest, response: SkillList, permission: 'write' },
  'skills:rollback': { request: SkillRef, response: SkillList, permission: 'write' },
  'skills:uninstall': { request: SkillRef, response: SkillList, permission: 'write' },
  // Spawns the project's dev script (code execution): write. Stop and status only observe/stop what Orbyte started.
  'preview:start': { request: scoped(PreviewEmpty), response: PreviewStatus, permission: 'write' },
  'preview:stop': { request: scoped(PreviewEmpty), response: PreviewStatus, permission: 'read' },
  'preview:status': { request: scoped(PreviewEmpty), response: PreviewStatus, permission: 'read' },
  'preview:device': { request: scoped(PreviewDevice), response: PreviewStatus, permission: 'read' },
  'preview:tab': { request: scoped(PreviewTab), response: PreviewStatus, permission: 'read' },
  'preview:zoom': { request: scoped(PreviewZoom), response: PreviewStatus, permission: 'read' },
  'preview:find': { request: scoped(PreviewFind), response: PreviewStatus, permission: 'read' },
  'preview:devtools': { request: scoped(PreviewDevtools), response: PreviewStatus, permission: 'read' },
  'preview:shot': { request: scoped(PreviewEmpty), response: PreviewShot, permission: 'read' },
  'preview:inspect': { request: scoped(PreviewInspect), response: PreviewInspectResult, permission: 'write' },
  // Voice: download fetches ~44 MB of speech models (network), start opens the recognizer. The mic itself is the renderer's.
  'voice:status': { request: VoiceEmpty, response: VoiceStatus, permission: 'read' },
  'voice:download': { request: VoiceEmpty, response: VoiceStatus, permission: 'write' },
  'voice:start': { request: VoiceEmpty, response: VoiceStatus, permission: 'write' },
  'voice:audio': { request: VoiceAudio, response: VoiceEmpty, permission: 'write' },
  'voice:stop': { request: VoiceEmpty, response: VoiceStatus, permission: 'read' },
  'voice:cancel': { request: VoiceEmpty, response: VoiceStatus, permission: 'write' },
  // Reads one page through headless system Chrome. Non-loopback origins need a native main-process confirmation per origin per session.
  'chrome:open': { request: ChromeOpen, response: ChromeState, permission: 'write' },
  'chrome:state': { request: ChromeEmpty, response: ChromeState, permission: 'read' },
  'chrome:tab': { request: ChromeTab, response: ChromeState, permission: 'write' },
  'chrome:go': { request: ChromeGo, response: ChromeState, permission: 'write' },
  'chrome:nav': { request: ChromeNav, response: ChromeState, permission: 'write' },
  'chrome:input': { request: ChromeInput, response: ChromeEmpty, permission: 'write' },
  'chrome:stop': { request: ChromeEmpty, response: ChromeState, permission: 'write' },
  // The Browser tab: the user's own signed-in browser (native views in the main process); never reachable by the agent.
  'web:state': { request: WebEmpty, response: WebState, permission: 'read' },
  'web:go': { request: WebGo, response: WebState, permission: 'write' },
  'web:tab': { request: WebTabAction, response: WebState, permission: 'write' },
  'web:nav': { request: WebNav, response: WebState, permission: 'write' },
  'web:bounds': { request: WebBounds, response: WebEmpty, permission: 'read' },
  'web:clear': { request: WebClear, response: WebState, permission: 'write' },
  'browser:read': { request: BrowserReadRequest, response: BrowserReadResult, permission: 'write' },
  'preview:open': { request: scoped(PreviewOpen), response: PreviewStatus, permission: 'write' },
  'preview:fullscreen': { request: scoped(PreviewFullscreen), response: PreviewStatus, permission: 'read' },
  'preview:go': { request: scoped(PreviewGo), response: PreviewStatus, permission: 'read' },
  'preview:nav': { request: scoped(PreviewNav), response: PreviewStatus, permission: 'read' },
  'tasks:cancel': { request: scoped(TaskIdRequest), response: TaskCancelResult, permission: 'read' },
  'approvals:pending': {
    request: NoArgs,
    response: z.array(z.object({ taskId: z.string(), patch: PatchArtifact }).strict()),
    permission: 'read',
  },
  // A decision lets a staged patch reach disk, so it is a write.
  'approvals:decide': { request: ApprovalDecisionRequest, response: z.null(), permission: 'write' },
  // Reads the waiting patch's base and proposed text for the in-editor diff; only patches still waiting in the broker.
  'approvals:check': { request: scoped(ApprovalPreviewRequest.extend({ checks: z.array(ProofCheckId).min(1).max(4) })), response: ProofResult, permission: 'write' },
  'approvals:preview': { request: ApprovalPreviewRequest, response: ApprovalPreview, permission: 'read' },
  // Claude Code IDE bridge (src/main/ide-bridge). Selection and @-mention send the open file to connected CLI sessions.
  'ide:status': { request: NoArgs, response: IdeStatus, permission: 'read' },
  'ide:selection': { request: IdeSelectionRequest, response: IdeSent, permission: 'read' },
  'ide:atMention': { request: IdeSelectionRequest, response: IdeSent, permission: 'read' },
  'ide:pending': { request: NoArgs, response: z.array(IdeDiffInfo).max(64), permission: 'read' },
  'ide:diffPreview': { request: IdeDiffIdRequest, response: ApprovalPreview, permission: 'read' },
  // Accept lets the CLI write the file with the accepted text, so it is a write.
  'ide:diffDecide': { request: IdeDiffDecideRequest, response: z.null(), permission: 'write' },
} as const satisfies Record<Channel, { request: z.ZodType; response: z.ZodType; permission: Permission }>;

export type Contract = typeof CONTRACT;
export type Req<C extends Channel> = z.input<Contract[C]['request']>;
export type Res<C extends Channel> = z.output<Contract[C]['response']>;

/** Default per-channel payload cap, checked before parsing. */
export const MAX_PAYLOAD_BYTES = 1024 * 1024;
