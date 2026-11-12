// Channel names only — no zod import, so the sandboxed preload stays dependency-free.
export const CHANNELS = [
  'app:getInfo',
  'settings:get',
  'settings:update',
  'secrets:status',
  'secrets:list',
  'secrets:store',
  'secrets:delete',
  'workspace:open',
  'workspace:current',
  'workspace:list',
  'workspace:read',
  'workspace:write',
  'workspace:mkdir',
  'workspace:rename',
  'workspace:delete',
  'workspace:reveal',
  'workspace:files',
  'workspace:search',
  'git:status',
  'git:diff',
  'git:stage',
  'git:unstage',
  'git:commit',
  'terminal:create',
  'terminal:write',
  'terminal:resize',
  'terminal:kill',
  'providers:list',
  'providers:add',
  'providers:remove',
  'providers:setEnabled',
  'providers:route',
  'tasks:list',
  'tasks:events',
  'tasks:export',
  'tasks:delete',
  'tasks:rename',
  'tasks:run',
  'tasks:cancel',
  'tasks:undo',
  'proof:run',
  'skills:list',
  'skills:inspect',
  'skills:install',
  'skills:setEnabled',
  'skills:rollback',
  'skills:uninstall',
  'preview:start',
  'preview:stop',
  'preview:status',
  'approvals:pending',
  'approvals:decide',
] as const;

export type Channel = (typeof CHANNELS)[number];

/** Main -> renderer events. The preload forwards only these, and only the payload (never the IpcRendererEvent). */
export const EVENTS = ['terminal:data', 'terminal:exit', 'tasks:progress', 'tasks:usage', 'workspace:changed'] as const;
export type EventName = (typeof EVENTS)[number];

export const isChannel = (value: unknown): value is Channel =>
  typeof value === 'string' && (CHANNELS as readonly string[]).includes(value);
