// Claude pane (Drift-style): the skills, agents, slash commands and rules (CLAUDE.md / .claude/rules) that Claude Code
// loads for this project and for the user, in one list, with a preview. Your own and project items can be edited and new
// ones created from a template (only on a click); plugin items are read-only. Nothing is run or sent. The renderer gets names, descriptions and an opaque id; absolute paths stay here. A project item also carries its
// project-relative path so the editor can open it (the renderer already sees project-relative paths). File text is
// untrusted and only ever displayed as plain text.
import { lstat, mkdir, open, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import type { ClaudeItem, ClaudeItemList, ClaudeItemText } from '../../shared/schemas/skills';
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
  files = next;
  const order = { rule: 0, skill: 1, agent: 2, command: 3 } as const;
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
  await writeFile(file, text, 'utf8');
  return { saved: true };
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
