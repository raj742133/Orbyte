// Claude pane (Drift-style): the skills, agents, slash commands and rules (CLAUDE.md / .claude/rules) that Claude Code
// loads for this project and for the user, in one list, with a preview. Your own and project items can be edited and new
// ones created from a template (only on a click); plugin items are read-only. Nothing is run or sent. The renderer gets names, descriptions and an opaque id; absolute paths stay here. A project item also carries its
// project-relative path so the editor can open it (the renderer already sees project-relative paths). File text is
// untrusted and only ever displayed as plain text.
import { copyFile, cp, lstat, mkdir, open, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import type { ClaudeItem, ClaudeItemList, ClaudeItemText, ClaudeToggles, ClaudeTogglesChange } from '../../shared/schemas/skills';
import { AppError } from '../errors';
import { type DiscoverRoots, discoverSkills, head, parseFrontmatter, skillFile } from './discover';

const MAX_ITEMS = 600;
const MAX_READ = 64 * 1024;
let files = new Map<string, string>();

async function mdFiles(dir: string, depth = 0): Promise<string[]> {
  if (depth > 3) return [];
  try {
    const out: string[] = [];
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) out.push(...(await mdFiles(join(dir, e.name), depth + 1)));
      else if (e.isFile() && e.name.toLowerCase().endsWith('.md')) out.push(join(dir, e.name));
    }
    return out;
  } catch {
    return [];
  }
}

const stem = (base: string, file: string) => relative(base, file).replace(/\.md$/i, '').split(sep).join(':');

export async function discoverClaudeConfig(roots: DiscoverRoots): Promise<ClaudeItemList> {
  const next = new Map<string, string>();
  const items: ClaudeItem[] = [];
  const add = (kind: ClaudeItem['kind'], origin: ClaudeItem['origin'], name: string, description: string, file: string, plugin?: string) => {
    const id = `${kind}:${origin}:${plugin ?? ''}:${name}`.slice(0, 300);
    if (next.has(id) || items.length >= MAX_ITEMS) return;
    next.set(id, file);
    const projectPath = origin === 'project' && roots.projectRoot ? relative(roots.projectRoot, file).split(sep).join('/') : undefined;
    items.push({ id, kind, origin, name: name.slice(0, 120), description: description.slice(0, 500), ...(plugin ? { plugin: plugin.slice(0, 80) } : {}), ...(projectPath ? { projectPath } : {}) });
  };

  const skills = await discoverSkills(roots);
  for (const s of skills.skills) {
    const f = skillFile.get(s);
    if (f) add('skill', s.origin, s.name, s.description, f, s.plugin);
  }
  const places: [ClaudeItem['origin'], string][] = [...(roots.projectRoot ? ([['project', join(roots.projectRoot, '.claude')]] as [ClaudeItem['origin'], string][]) : []), ['user', roots.claudeHome]];
  for (const [origin, base] of places) {
    for (const kind of ['agents', 'commands'] as const) {
      for (const f of await mdFiles(join(base, kind))) {
        const fm = parseFrontmatter((await head(f)) ?? '');
        add(kind === 'agents' ? 'agent' : 'command', origin, kind === 'agents' ? (fm.name ?? stem(join(base, kind), f)) : `/${stem(join(base, kind), f)}`, fm.description ?? '', f);
      }
    }
    for (const f of await mdFiles(join(base, 'rules'))) add('rule', origin, `rules/${stem(join(base, 'rules'), f)}`, '', f);
  }
  const rulesFiles: [ClaudeItem['origin'], string][] = [
    ...(roots.projectRoot ? ([['project', join(roots.projectRoot, 'CLAUDE.md')], ['project', join(roots.projectRoot, '.claude', 'CLAUDE.md')]] as [ClaudeItem['origin'], string][]) : []),
    ['user', join(roots.claudeHome, 'CLAUDE.md')],
  ];
  for (const [origin, f] of rulesFiles) {
    if ((await head(f)) !== null) add('rule', origin, origin === 'user' ? '~/.claude/CLAUDE.md' : 'CLAUDE.md', origin === 'user' ? 'Your instructions for every project' : 'Instructions for this project', f);
  }
  // Claude Code's settings files (permissions, hooks, env, model). Shown and editable as JSON; never copied.
  const settingsFiles: [ClaudeItem['origin'], string, string, string][] = [
    ...(roots.projectRoot
      ? ([
          ['project', join(roots.projectRoot, '.claude', 'settings.json'), '.claude/settings.json', 'Shared project settings'],
          ['project', join(roots.projectRoot, '.claude', 'settings.local.json'), '.claude/settings.local.json', 'Your local project settings (not committed)'],
        ] as [ClaudeItem['origin'], string, string, string][])
      : []),
    ['user', join(roots.claudeHome, 'settings.json'), '~/.claude/settings.json', 'Your settings for every project'],
  ];
  for (const [origin, f, name, desc] of settingsFiles) {
    if ((await head(f)) !== null) add('settings', origin, name, desc, f);
  }
  files = next;
  const order = { settings: 0, rule: 1, skill: 2, agent: 3, command: 4 } as const;
  items.sort((a, b) => order[a.kind] - order[b.kind] || a.origin.localeCompare(b.origin) || a.name.localeCompare(b.name));
  return { items, truncated: items.length >= MAX_ITEMS || skills.truncated };
}

/** Text of an item from the last listing, capped. Only ids that listing produced are readable. */
export async function readClaudeItem(id: string): Promise<ClaudeItemText> {
  const file = files.get(id);
  if (!file) throw new AppError('NOT_FOUND', 'That item is no longer listed. Refresh the list.');
  const st = await lstat(file);
  if (!st.isFile()) throw new AppError('NOT_FOUND', 'That item is not a file.');
  const fh = await open(file, 'r');
  try {
    const buf = Buffer.alloc(Math.min(st.size, MAX_READ));
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    return { text: buf.subarray(0, bytesRead).toString('utf8'), truncated: st.size > MAX_READ };
  } finally {
    await fh.close();
  }
}

/** Saves edited text over an item from the last listing. Only your own and project items; plugin items stay read-only. */
export async function writeClaudeItem(id: string, text: string): Promise<{ saved: boolean }> {
  const file = files.get(id);
  if (!file) throw new AppError('NOT_FOUND', 'That item is no longer listed. Refresh the list.');
  if (id.split(':')[1] === 'plugin') throw new AppError('VALIDATION', 'Plugin items are read-only.');
  const st = await lstat(file);
  if (!st.isFile()) throw new AppError('NOT_FOUND', 'That item is not a file.');
  if (st.size > MAX_READ) throw new AppError('VALIDATION', 'That file is too large to edit here; open it in an editor.');
  if (id.startsWith('settings:')) {
    try {
      const v: unknown = JSON.parse(text);
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
    } catch {
      throw new AppError('VALIDATION', 'Settings must be a JSON object. Nothing was saved.');
    }
  }
  await writeFile(file, text, 'utf8');
  return { saved: true };
}

/**
 * Copies an agent, command, skill (its whole folder) or rule between your ~/.claude and this project's .claude, at the
 * same relative path. Never overwrites, skips links, and refuses settings and plugin items.
 */
export async function copyClaudeItem(roots: DiscoverRoots, id: string, to: 'user' | 'project'): Promise<ClaudeItemList> {
  const file = files.get(id);
  if (!file) throw new AppError('NOT_FOUND', 'That item is no longer listed. Refresh the list.');
  const [kind, origin] = id.split(':');
  if (kind === 'settings') throw new AppError('VALIDATION', 'Settings files are not copied; edit the one you want.');
  if ((origin !== 'user' && origin !== 'project') || origin === to) throw new AppError('VALIDATION', 'Only your own and project items can be copied to the other place.');
  if (!roots.projectRoot) throw new AppError('VALIDATION', 'Open a folder first.');
  const base = (o: 'user' | 'project') => (o === 'user' ? roots.claudeHome : join(roots.projectRoot!, '.claude'));
  const src = kind === 'skill' ? dirname(file) : file;
  const rel = relative(base(origin), src);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new AppError('VALIDATION', 'This item lives outside .claude and cannot be copied.');
  const target = join(base(to), rel);
  await mkdir(dirname(target), { recursive: true });
  try {
    await cp(src, target, { recursive: kind === 'skill', errorOnExist: true, force: false, filter: async (p) => !(await lstat(p)).isSymbolicLink() });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ERR_FS_CP_EEXIST' || code === 'EEXIST') throw new AppError('VALIDATION', 'An item with that name is already there.');
    throw e;
  }
  return discoverClaudeConfig(roots);
}

export const NEW_ITEM_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const TEMPLATES = {
  agent: (n: string) => `---\nname: ${n}\ndescription: When Claude should use this agent\n---\n\nYou are a focused agent. Describe its job here.\n`,
  command: () => `---\ndescription: What this command does\n---\n\nThe prompt Claude runs when you type this command. $ARGUMENTS is what follows it.\n`,
  skill: (n: string) => `---\nname: ${n}\ndescription: When Claude should use this skill\n---\n\n# ${n}\n\nSteps Claude follows.\n`,
  rule: (n: string) => `# ${n}\n\nA rule Claude follows in this scope.\n`,
} as const;

/** Creates a new agent, command, skill or rule from a template, for you (~/.claude) or this project (.claude). Never overwrites. */
export async function createClaudeItem(roots: DiscoverRoots, req: { kind: keyof typeof TEMPLATES; scope: 'user' | 'project'; name: string }): Promise<ClaudeItemList> {
  if (!NEW_ITEM_NAME.test(req.name)) throw new AppError('VALIDATION', 'Use lowercase letters, digits and dashes.');
  if (req.scope === 'project' && !roots.projectRoot) throw new AppError('VALIDATION', 'Open a folder first.');
  const base = req.scope === 'user' ? roots.claudeHome : join(roots.projectRoot!, '.claude');
  const file = req.kind === 'skill' ? join(base, 'skills', req.name, 'SKILL.md') : join(base, `${req.kind}s`, `${req.name}.md`);
  await mkdir(dirname(file), { recursive: true });
  try {
    await writeFile(file, TEMPLATES[req.kind](req.name), { encoding: 'utf8', flag: 'wx' });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new AppError('VALIDATION', 'An item with that name already exists.');
    throw e;
  }
  return discoverClaudeConfig(roots);
}

// ── Turning Claude Code plugins and skills on or off ──────────────────────────────────────────────────────────────
// Verified against Claude Code 2.1.325 (its settings schema, read from the installed binary on 2026-12-08):
//  - enabledPlugins: { "<plugin>@<marketplace>": true | false } turns a whole plugin (its skills, agents, commands,
//    hooks and MCP servers) on or off. User < project < local < flag < policy precedence.
//  - skillOverrides: { "<skill name>": "on" | "name-only" | "user-invocable-only" | "off" } per skill; "off" hides it from
//    both Claude and /name. Absent = on. Plugin skills are matched by their qualified "<plugin>:<skill>" name.
// Orbyte writes only these two keys of ~/.claude/settings.json, after a native confirm, and copies the previous file to
// settings.json.orbyte-backup first. Everything else in the file is kept as parsed.

const PLUGIN_ID = /^[A-Za-z0-9._-]{1,100}@[A-Za-z0-9._-]{1,100}$/;
const OVERRIDES = new Set(['on', 'name-only', 'user-invocable-only', 'off']);

type Json = Record<string, unknown>;
async function readJson(file: string): Promise<{ data: Json; exists: boolean }> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { data: {}, exists: false };
    throw e;
  }
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new AppError('VALIDATION', `${file.endsWith('settings.json') ? '~/.claude/settings.json' : 'A Claude Code file'} is not valid JSON. Fix it first; nothing was changed.`);
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new AppError('VALIDATION', 'Claude Code settings must be a JSON object; nothing was changed.');
  return { data: v as Json, exists: true };
}

/** Installed plugins (from Claude Code's own plugins/installed_plugins.json), whether each is on, and the per-skill overrides. */
export async function readClaudeToggles(claudeHome: string): Promise<ClaudeToggles> {
  const settings = await readJson(join(claudeHome, 'settings.json')).catch(() => ({ data: {} as Json, exists: false }));
  const installed = await readJson(join(claudeHome, 'plugins', 'installed_plugins.json')).catch(() => ({ data: {} as Json, exists: false }));
  const enabled = (settings.data['enabledPlugins'] && typeof settings.data['enabledPlugins'] === 'object' ? settings.data['enabledPlugins'] : {}) as Json;
  const ids = Object.keys((installed.data['plugins'] && typeof installed.data['plugins'] === 'object' ? installed.data['plugins'] : {}) as Json).filter((k) => PLUGIN_ID.test(k));
  for (const k of Object.keys(enabled)) if (PLUGIN_ID.test(k) && !ids.includes(k)) ids.push(k);
  const plugins = ids.slice(0, 200).map((id) => {
    const at = id.lastIndexOf('@');
    return { id, name: id.slice(0, at), marketplace: id.slice(at + 1), enabled: enabled[id] === true, installed: true };
  });
  plugins.sort((a, b) => a.name.localeCompare(b.name));
  const raw = (settings.data['skillOverrides'] && typeof settings.data['skillOverrides'] === 'object' ? settings.data['skillOverrides'] : {}) as Json;
  const skillOverrides: Record<string, 'on' | 'name-only' | 'user-invocable-only' | 'off'> = {};
  for (const [k, v] of Object.entries(raw).slice(0, 600)) if (typeof v === 'string' && OVERRIDES.has(v) && k.length <= 200) skillOverrides[k] = v as 'off';
  return { plugins, skillOverrides, settingsExists: settings.exists };
}

/** Pure: the settings object with the change applied (only enabledPlugins and skillOverrides are touched). */
export function applyToggles(data: Json, change: ClaudeTogglesChange): Json {
  const next: Json = { ...data };
  if (change.plugins && Object.keys(change.plugins).length) {
    const ep = { ...((data['enabledPlugins'] && typeof data['enabledPlugins'] === 'object' && !Array.isArray(data['enabledPlugins']) ? data['enabledPlugins'] : {}) as Json) };
    for (const [id, on] of Object.entries(change.plugins)) if (PLUGIN_ID.test(id)) ep[id] = on;
    next['enabledPlugins'] = ep;
  }
  if (change.skills && Object.keys(change.skills).length) {
    const so = { ...((data['skillOverrides'] && typeof data['skillOverrides'] === 'object' && !Array.isArray(data['skillOverrides']) ? data['skillOverrides'] : {}) as Json) };
    for (const [name, v] of Object.entries(change.skills)) {
      if (v === 'on') delete so[name];
      else so[name] = 'off';
    }
    if (Object.keys(so).length) next['skillOverrides'] = so;
    else delete next['skillOverrides'];
  }
  return next;
}

/** Pure: a short, plain-text list of what a change does, for the confirm dialog. */
export function describeToggles(change: ClaudeTogglesChange): string {
  const lines: string[] = [];
  const on = Object.entries(change.plugins ?? {}).filter(([, v]) => v).map(([k]) => k);
  const off = Object.entries(change.plugins ?? {}).filter(([, v]) => !v).map(([k]) => k);
  const son = Object.entries(change.skills ?? {}).filter(([, v]) => v === 'on').map(([k]) => k);
  const soff = Object.entries(change.skills ?? {}).filter(([, v]) => v === 'off').map(([k]) => k);
  const list = (xs: string[]) => xs.slice(0, 12).join(', ') + (xs.length > 12 ? `, and ${xs.length - 12} more` : '');
  if (on.length) lines.push(`Turn on plugin${on.length > 1 ? 's' : ''}: ${list(on)}`);
  if (off.length) lines.push(`Turn off plugin${off.length > 1 ? 's' : ''} (their skills, agents, commands, hooks and MCP servers): ${list(off)}`);
  if (son.length) lines.push(`Show skill${son.length > 1 ? 's' : ''} again: ${list(son)}`);
  if (soff.length) lines.push(`Hide skill${soff.length > 1 ? 's' : ''} from Claude and /name: ${list(soff)}`);
  return lines.join('\n');
}

/**
 * Writes the change to ~/.claude/settings.json after `confirm` says yes. The previous file is copied to
 * settings.json.orbyte-backup first; the new one is written to a temp file and renamed over it.
 */
export async function setClaudeToggles(claudeHome: string, change: ClaudeTogglesChange, confirm: (detail: string) => Promise<boolean>): Promise<ClaudeToggles & { saved: boolean }> {
  const file = join(claudeHome, 'settings.json');
  const detail = describeToggles(change);
  if (!detail) return { ...(await readClaudeToggles(claudeHome)), saved: false };
  const { data, exists } = await readJson(file);
  if (!(await confirm(`${detail}\n\nWrites ~/.claude/settings.json (enabledPlugins / skillOverrides only). A copy of the current file is saved as settings.json.orbyte-backup. Applies to Claude Code sessions started after this, in the terminal and in Orbyte.`))) {
    return { ...(await readClaudeToggles(claudeHome)), saved: false };
  }
  await mkdir(claudeHome, { recursive: true });
  if (exists) await copyFile(file, `${file}.orbyte-backup`);
  const tmp = `${file}.orbyte-tmp`;
  await writeFile(tmp, `${JSON.stringify(applyToggles(data, change), null, 2)}\n`, 'utf8');
  await rename(tmp, file);
  return { ...(await readClaudeToggles(claudeHome)), saved: true };
}
