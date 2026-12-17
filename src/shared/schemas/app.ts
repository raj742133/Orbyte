// Phase 1 app schemas: settings, secret refs, error envelope.
import { ExtensionState } from '../extensions';

/** Settings > Editor. Auto-save: off, a second after typing stops, or when the editor loses focus. */
export const EditorSettings = z
  .object({
    wordWrap: z.boolean(),
    minimap: z.boolean(),
    fontSize: z.number().int().min(9).max(32),
    tabSize: z.union([z.literal(2), z.literal(4), z.literal(8)]),
    autoSave: z.enum(['off', 'afterDelay', 'onFocusChange']),
    stickyScroll: z.boolean(),
  })
  .strict();
export type EditorSettings = z.infer<typeof EditorSettings>;
export const DEFAULT_EDITOR: EditorSettings = { wordWrap: false, minimap: false, fontSize: 13, tabSize: 2, autoSave: 'off', stickyScroll: true };
import { z } from 'zod';

export const THEMES = ['dark', 'light', 'system'] as const;
export const ACCENTS = ['blue', 'red', 'green', 'purple', 'amber', 'pink', 'teal', 'mono'] as const;

export const Theme = z.enum(THEMES);
export const Accent = z.enum(ACCENTS);

/** Hold-to-talk shortcut: one to three modifiers and one key, e.g. "Ctrl+Alt+Space" (see voice-hold.ts). */
export const VoiceKey = z.string().regex(/^(?:(?:Ctrl|Alt|Shift|Meta)\+){1,3}(?:Space|[A-Z0-9]|F(?:[1-9]|1[0-2]))$/);

// githubClientId is a public OAuth App client ID (never a secret); empty means "use ORBYTE_GITHUB_CLIENT_ID or stay signed out".
// updateCheck: opt-in, ask GitHub for a newer release once a day at start-up (Settings > Updates).
// updateDownload: opt-in, download and verify a newer release in the background; it installs when Orbyte closes.
// voiceCommands / voiceKey: View > Voice commands, and the hold-to-talk shortcut (Settings > Voice commands).
export const Settings = z
  .object({ theme: Theme, accent: Accent, autoDraft: z.boolean(), autoFetch: z.boolean(), githubClientId: z.string().regex(/^([A-Za-z0-9._-]{8,64})?$/), ideBridge: z.boolean(), leanChat: z.boolean(), autoCompact: z.boolean(), compactAt: z.number().int().min(1).max(95), voiceCommands: z.boolean(), voiceKey: VoiceKey, updateCheck: z.boolean(), updateDownload: z.boolean(), extensions: ExtensionState, editor: EditorSettings })
  .strict();
export const SettingsPatch = Settings.partial().strict();
export const DEFAULT_SETTINGS: Settings = { theme: 'system', accent: 'blue', autoDraft: true, autoFetch: true, githubClientId: '', ideBridge: true, leanChat: true, autoCompact: true, compactAt: 75, voiceCommands: true, voiceKey: 'Ctrl+Alt+Space', updateCheck: false, updateDownload: false, extensions: {}, editor: DEFAULT_EDITOR };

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
    /** Unpackaged test run with an isolated user-data folder: the first-run dialog does not open by itself. */
    testRun: z.boolean().optional(),
    /** The window has no native buttons (Tauri build): the app draws minimize / maximize / close itself. */
    windowControls: z.boolean().optional(),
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
