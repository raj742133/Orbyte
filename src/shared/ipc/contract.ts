// The single IPC contract table (ARCHITECTURE §3).
import { z } from 'zod';
import { AppInfo, SecretRef, SecretStoreRequest, Settings, SettingsPatch } from '../schemas/app';
import {
  FileContent,
  GitDiff,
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
import { AgentEvent, ApprovalDecisionRequest, PatchArtifact, TaskExport, TaskCancelResult, TaskIdRequest, TaskRun, TaskRunRequest, TaskUndoResult } from '../schemas/agent';
import { PreviewEmpty, PreviewStatus } from '../schemas/preview';
import { ProofResult, ProofRunRequest } from '../schemas/proof';
import { SkillInspectRequest, SkillInstallRequest, SkillList, SkillPreview, SkillRef, SkillSetEnabledRequest } from '../schemas/skills';
import type { Channel } from './channels';

/** read: allowed in safe mode. write: blocked in safe mode. */
export type Permission = 'read' | 'write';

const NoArgs = z.undefined();

export const CONTRACT = {
  'app:getInfo': { request: NoArgs, response: AppInfo, permission: 'read' },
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
  // Opening a folder only reads; the root comes from the native picker in main, never from the renderer.
  'workspace:open': { request: NoArgs, response: WorkspaceInfo, permission: 'read' },
  'workspace:current': { request: NoArgs, response: WorkspaceInfo, permission: 'read' },
  'workspace:list': { request: ListRequest, response: ListResult, permission: 'read' },
  'workspace:read': { request: ReadRequest, response: FileContent, permission: 'read' },
  'workspace:write': { request: WriteRequest, response: WriteResult, permission: 'write' },
  // Folder and path operations are writes (blocked in safe mode). Delete moves to the OS trash, never a hard delete.
  'workspace:mkdir': { request: PathRequest, response: OkResult, permission: 'write' },
  'workspace:rename': { request: RenameRequest, response: OkResult, permission: 'write' },
  'workspace:delete': { request: PathRequest, response: OkResult, permission: 'write' },
  'workspace:reveal': { request: PathRequest, response: OkResult, permission: 'read' },
  'workspace:files': { request: NoArgs, response: FilesResult, permission: 'read' },
  'workspace:search': { request: SearchRequest, response: SearchResult, permission: 'read' },
  'git:status': { request: NoArgs, response: GitStatus, permission: 'read' },
  'git:diff': { request: GitDiffRequest, response: GitDiff, permission: 'read' },
  'git:stage': { request: GitPathsRequest, response: OkResult, permission: 'write' },
  'git:unstage': { request: GitPathsRequest, response: OkResult, permission: 'write' },
  'git:commit': { request: GitCommitRequest, response: OkResult, permission: 'write' },
  // Starting a shell or typing into it runs commands, so both are blocked in safe mode. Resize and kill are not.
  'terminal:create': { request: TerminalCreateRequest, response: TerminalInfo, permission: 'write' },
  'terminal:write': { request: TerminalWriteRequest, response: z.null(), permission: 'write' },
  'terminal:resize': { request: TerminalResizeRequest, response: z.null(), permission: 'read' },
  'terminal:kill': { request: TerminalIdRequest, response: TerminalKillResult, permission: 'read' },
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
  'tasks:list': { request: NoArgs, response: z.array(TaskRun), permission: 'read' },
  'tasks:events': { request: TaskIdRequest, response: z.array(AgentEvent), permission: 'read' },
  'tasks:export': { request: TaskIdRequest, response: TaskExport, permission: 'read' },
  // Deleting history is a write: blocked in safe mode, refused for open tasks.
  'tasks:rename': { request: z.object({ taskId: z.string().min(1).max(200), title: z.string().trim().min(1).max(120) }).strict(), response: TaskRun, permission: 'write' },
  'tasks:delete': { request: TaskIdRequest, response: z.object({ deleted: z.boolean() }).strict(), permission: 'write' },
  // Running a task spawns a provider process and can stage patches, so it is a write (blocked in safe mode).
  'tasks:run': { request: TaskRunRequest, response: TaskRun, permission: 'write' },
  // Stopping only ever reduces activity, so it stays available.
  // Reverting the agent's applied patches writes files, so it is a write (blocked in safe mode).
  'tasks:undo': { request: TaskIdRequest, response: TaskUndoResult, permission: 'write' },
  // Runs the project's own scripts (code execution), so it is a write: click-only and blocked in safe mode.
  'proof:run': { request: ProofRunRequest, response: ProofResult, permission: 'write' },
  'skills:list': { request: NoArgs, response: SkillList, permission: 'read' },
  'skills:inspect': { request: SkillInspectRequest, response: SkillPreview, permission: 'write' },
  'skills:install': { request: SkillInstallRequest, response: SkillList, permission: 'write' },
  'skills:setEnabled': { request: SkillSetEnabledRequest, response: SkillList, permission: 'write' },
  'skills:rollback': { request: SkillRef, response: SkillList, permission: 'write' },
  'skills:uninstall': { request: SkillRef, response: SkillList, permission: 'write' },
  // Spawns the project's dev script (code execution): write. Stop and status only observe/stop what Orbyte started.
  'preview:start': { request: PreviewEmpty, response: PreviewStatus, permission: 'write' },
  'preview:stop': { request: PreviewEmpty, response: PreviewStatus, permission: 'read' },
  'preview:status': { request: PreviewEmpty, response: PreviewStatus, permission: 'read' },
  'tasks:cancel': { request: TaskIdRequest, response: TaskCancelResult, permission: 'read' },
  'approvals:pending': {
    request: NoArgs,
    response: z.array(z.object({ taskId: z.string(), patch: PatchArtifact }).strict()),
    permission: 'read',
  },
  // A decision lets a staged patch reach disk, so it is a write.
  'approvals:decide': { request: ApprovalDecisionRequest, response: z.null(), permission: 'write' },
} as const satisfies Record<Channel, { request: z.ZodType; response: z.ZodType; permission: Permission }>;

export type Contract = typeof CONTRACT;
export type Req<C extends Channel> = z.input<Contract[C]['request']>;
export type Res<C extends Channel> = z.output<Contract[C]['response']>;

/** Default per-channel payload cap, checked before parsing. */
export const MAX_PAYLOAD_BYTES = 1024 * 1024;
