// Phase 1 app schemas: settings, secret refs, error envelope.
import { z } from 'zod';

export const THEMES = ['dark', 'light', 'system'] as const;
export const ACCENTS = ['blue', 'red', 'green', 'purple', 'amber', 'pink', 'teal', 'mono'] as const;

export const Theme = z.enum(THEMES);
export const Accent = z.enum(ACCENTS);

export const Settings = z.object({ theme: Theme, accent: Accent, autoDraft: z.boolean() }).strict();
export const SettingsPatch = Settings.partial().strict();
export const DEFAULT_SETTINGS: Settings = { theme: 'system', accent: 'blue', autoDraft: true };

export const SecretRef = z
  .object({
    id: z.string().uuid(),
    label: z.string().min(1).max(100),
    providerId: z.string().min(1).max(100),
    createdAt: z.number(),
  })
  .strict();

export const SecretStoreRequest = z
  .object({
    label: z.string().trim().min(1).max(100),
    providerId: z.string().trim().min(1).max(100),
    value: z.string().min(1).max(16_384),
  })
  .strict();

export const ErrorCode = z.enum([
  'UNKNOWN_CHANNEL',
  'FORBIDDEN_ORIGIN',
  'PAYLOAD_TOO_LARGE',
  'VALIDATION',
  'PERMISSION_DENIED',
  'SAFE_MODE',
  'SECRETS_UNAVAILABLE',
  'NOT_FOUND',
  'INTERNAL',
  // Phase 2
  'PATH_REJECTED',
  'CONFLICT',
  'TOO_LARGE',
  'BINARY',
  'NO_WORKSPACE',
  'BUSY',
  'GIT_UNAVAILABLE',
  // Phase 3
  'PROVIDER_NOT_FOUND',
  'PROVIDER_FAILED',
]);

export const AppInfo = z
  .object({
    version: z.string(),
    platform: z.string(),
    safeMode: z.boolean(),
    safeModeReason: z.string().nullable(),
    startupMs: z.number().nullable(),
  })
  .strict();

export type Theme = z.infer<typeof Theme>;
export type Accent = z.infer<typeof Accent>;
export type Settings = z.infer<typeof Settings>;
export type SettingsPatch = z.infer<typeof SettingsPatch>;
export type SecretRef = z.infer<typeof SecretRef>;
export type SecretStoreRequest = z.infer<typeof SecretStoreRequest>;
export type ErrorCode = z.infer<typeof ErrorCode>;
export type AppInfo = z.infer<typeof AppInfo>;

export type Result<T> = { ok: true; data: T } | { ok: false; code: ErrorCode; message: string };
