// Channel names only — no zod import, so the sandboxed preload stays dependency-free.
export const CHANNELS = [
  'app:getInfo',
  'settings:get',
  'settings:update',
  'secrets:status',
  'secrets:list',
  'secrets:store',
  'secrets:delete',
] as const;

export type Channel = (typeof CHANNELS)[number];

export const isChannel = (value: unknown): value is Channel =>
  typeof value === 'string' && (CHANNELS as readonly string[]).includes(value);
