// Phase 8 Skills contracts. The renderer sends a source string, a preview token and names; never paths, URLs or content.
import { z } from 'zod';

export const SkillScope = z.enum(['project', 'machine']);
export type SkillScope = z.infer<typeof SkillScope>;

/** Install folder name. Lower-case so two names can never collide on a case-insensitive disk. */
export const SkillName = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,62}$/).refine((s) => !/[.]$/.test(s) && !s.includes('..'));
const Sha = z.string().regex(/^[0-9a-f]{40}$/);
const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const RelPath = z.string().min(1).max(240);

export const SkillSourceRef = z
  .object({
    owner: z.string().max(40),
    repo: z.string().max(100),
    ref: z.string().max(200),
    sha: Sha,
    /** Folder of the skill inside the repository; '' for the repository root. */
    path: z.string().max(240),
  })
  .strict();

export const SkillFile = z.object({ path: RelPath, sha256: Sha256, bytes: z.number().int().nonnegative() }).strict();

/** Written next to the installed files as `.orbyte-skill.json`. Holds no local path. */
export const SkillManifest = z
  .object({
    version: z.literal(1),
    name: SkillName,
    source: SkillSourceRef,
    description: z.string().max(500),
    /** What the skill asks for. Shown to the user; Orbyte grants nothing from it. */
    requestedTools: z.array(z.string().max(80)).max(50),
    scripts: z.array(z.string().max(300)).max(100),
    hosts: z.array(z.string().max(255)).max(50),
    files: z.array(SkillFile).max(500),
    checksum: Sha256,
    installedAt: z.number().int(),
    enabled: z.boolean(),
  })
  .strict();
export type SkillManifest = z.infer<typeof SkillManifest>;

export const SkillDiff = z
  .object({
    fromSha: Sha,
    added: z.array(RelPath).max(200),
    removed: z.array(RelPath).max(200),
    changed: z.array(RelPath).max(200),
  })
  .strict();

export const SkillCandidate = z
  .object({
    name: SkillName,
    path: z.string().max(240),
    description: z.string().max(500),
    requestedTools: z.array(z.string().max(80)).max(50),
    scripts: z.array(z.string().max(300)).max(100),
    hosts: z.array(z.string().max(255)).max(50),
    fileCount: z.number().int().nonnegative(),
    bytes: z.number().int().nonnegative(),
    checksum: Sha256,
    /** Set when a skill with this name is already installed in the chosen scope. */
    installed: SkillDiff.nullable(),
  })
  .strict();
export type SkillCandidate = z.infer<typeof SkillCandidate>;

export const SkillOtherKind = z.enum(['mcp-server', 'cli-tool', 'ide-extension', 'template']);

export const SkillInspectRequest = z.object({ source: z.string().trim().min(3).max(300), scope: SkillScope }).strict();

export const SkillPreview = z
  .object({
    token: z.string().uuid(),
    scope: SkillScope,
    owner: z.string().max(40),
    repo: z.string().max(100),
    ref: z.string().max(200),
    sha: Sha,
    candidates: z.array(SkillCandidate).max(50),
    /** Found but not installable here: each needs its own installation and runtime approval. */
    others: z.array(z.object({ kind: SkillOtherKind, path: z.string().max(240) }).strict()).max(50),
    warnings: z.array(z.string().max(300)).max(20),
  })
  .strict();
export type SkillPreview = z.infer<typeof SkillPreview>;

export const SkillInstallRequest = z.object({ token: z.string().uuid(), name: SkillName }).strict();
export const SkillRef = z.object({ scope: SkillScope, name: SkillName }).strict();
export const SkillSetEnabledRequest = z.object({ scope: SkillScope, name: SkillName, enabled: z.boolean() }).strict();

export const InstalledSkill = z
  .object({
    scope: SkillScope,
    name: SkillName,
    source: SkillSourceRef,
    description: z.string().max(500),
    requestedTools: z.array(z.string().max(80)).max(50),
    scripts: z.array(z.string().max(300)).max(100),
    hosts: z.array(z.string().max(255)).max(50),
    fileCount: z.number().int().nonnegative(),
    installedAt: z.number().int(),
    enabled: z.boolean(),
    /** `modified`: files on disk no longer match the pinned checksums. A modified skill cannot be enabled. */
    state: z.enum(['ok', 'modified']),
    previousSha: Sha.nullable(),
  })
  .strict();
export type InstalledSkill = z.infer<typeof InstalledSkill>;

export const SkillList = z.object({ projectAvailable: z.boolean(), skills: z.array(InstalledSkill).max(400) }).strict();
export type SkillList = z.infer<typeof SkillList>;

/** A skill the Claude Code CLI loads by itself (read-only; Orbyte neither installs nor toggles these). No paths. */
export const LocalSkill = z
  .object({
    name: z.string().max(80),
    description: z.string().max(500),
    origin: z.enum(['user', 'project', 'plugin']),
    plugin: z.string().max(80).optional(),
  })
  .strict();
export type LocalSkill = z.infer<typeof LocalSkill>;

export const LocalSkillList = z.object({ skills: z.array(LocalSkill).max(400), truncated: z.boolean() }).strict();
export type LocalSkillList = z.infer<typeof LocalSkillList>;

/** Claude pane: one skill, agent, slash command or rule file Claude Code loads. id is opaque; projectPath only for project items. */
export const ClaudeItem = z
  .object({
    id: z.string().max(300),
    kind: z.enum(['skill', 'agent', 'command', 'rule', 'settings']),
    origin: z.enum(['user', 'project', 'plugin']),
    name: z.string().max(120),
    description: z.string().max(500),
    plugin: z.string().max(80).optional(),
    projectPath: z.string().max(500).optional(),
  })
  .strict();
export type ClaudeItem = z.infer<typeof ClaudeItem>;
export const ClaudeItemList = z.object({ items: z.array(ClaudeItem).max(600), truncated: z.boolean() }).strict();
export type ClaudeItemList = z.infer<typeof ClaudeItemList>;
/** Claude Code plugins (enabledPlugins) and per-skill overrides (skillOverrides) from ~/.claude/settings.json. */
export const ClaudeToggles = z
  .object({
    plugins: z.array(z.object({ id: z.string().max(201), name: z.string().max(100), marketplace: z.string().max(100), enabled: z.boolean(), installed: z.boolean() }).strict()).max(200),
    skillOverrides: z.record(z.string().max(200), z.enum(['on', 'name-only', 'user-invocable-only', 'off'])),
    settingsExists: z.boolean(),
  })
  .strict();
export type ClaudeToggles = z.infer<typeof ClaudeToggles>;
const SkillKey = z.string().min(1).max(200).regex(/^[A-Za-z0-9._:-]+$/);
export const ClaudeTogglesChange = z
  .object({
    plugins: z.record(z.string().regex(/^[A-Za-z0-9._-]{1,100}@[A-Za-z0-9._-]{1,100}$/), z.boolean()).optional(),
    skills: z.record(SkillKey, z.enum(['on', 'off'])).optional(),
  })
  .strict()
  .refine((c) => Object.keys(c.plugins ?? {}).length + Object.keys(c.skills ?? {}).length <= 600, 'Too many changes at once');
export type ClaudeTogglesChange = z.infer<typeof ClaudeTogglesChange>;
export const ClaudeItemText = z.object({ text: z.string().max(70_000), truncated: z.boolean() }).strict();
export type ClaudeItemText = z.infer<typeof ClaudeItemText>;
