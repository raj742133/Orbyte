// The single IPC contract table (ARCHITECTURE §3).
import { z } from 'zod';
import { AppInfo, SecretRef, SecretStoreRequest, Settings, SettingsPatch } from '../schemas/app';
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
} as const satisfies Record<Channel, { request: z.ZodType; response: z.ZodType; permission: Permission }>;

export type Contract = typeof CONTRACT;
export type Req<C extends Channel> = z.input<Contract[C]['request']>;
export type Res<C extends Channel> = z.output<Contract[C]['response']>;

/** Default per-channel payload cap, checked before parsing. */
export const MAX_PAYLOAD_BYTES = 1024 * 1024;
