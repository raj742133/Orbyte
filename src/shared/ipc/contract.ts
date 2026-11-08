// The single IPC contract table (ARCHITECTURE §3).
import { z } from 'zod';
import { AppInfo, SecretRef, SecretStoreRequest, Settings, SettingsPatch } from '../schemas/app';
import {
  FileContent,
  GitDiff,
  GitDiffRequest,
  GitStatus,
  ListRequest,
  ListResult,
  ReadRequest,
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
  'git:status': { request: NoArgs, response: GitStatus, permission: 'read' },
  'git:diff': { request: GitDiffRequest, response: GitDiff, permission: 'read' },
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
} as const satisfies Record<Channel, { request: z.ZodType; response: z.ZodType; permission: Permission }>;

export type Contract = typeof CONTRACT;
export type Req<C extends Channel> = z.input<Contract[C]['request']>;
export type Res<C extends Channel> = z.output<Contract[C]['response']>;

/** Default per-channel payload cap, checked before parsing. */
export const MAX_PAYLOAD_BYTES = 1024 * 1024;
