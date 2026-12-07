// Read-only discovery of the Agent Skills the Claude Code CLI itself loads: ~/.claude/skills, <project>/.claude/skills and
// installed plugins. Nothing is written, run or sent anywhere, and no file paths are returned: the renderer gets names and
// descriptions only. Everything read here is untrusted text and is only ever displayed.
import { lstat, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { LocalSkill, LocalSkillList } from '../../shared/schemas/skills';

export interface DiscoverRoots {
  /** `~/.claude` */
  claudeHome: string;
  /** Canonical root of the open folder, or null. */
  projectRoot: string | null;
}

const MAX_SKILLS = 400;
const MAX_DEPTH = 7;
const SKIP = new Set(['node_modules', '.git', 'temp_git_clones']);
/** The SKILL.md behind each discovered row, for the Claude pane's read-only preview. Never sent to the renderer. */
export const skillFile = new WeakMap<LocalSkill, string>();

/** First `name:` / `description:` of a SKILL.md frontmatter. Handles quotes and `>` / `|` block scalars; nothing else. */
export function parseFrontmatter(text: string): { name?: string; description?: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text.replace(/^﻿/, ''));
  if (!m) return {};
  const lines = m[1]!.split(/\r?\n/);
  const out: { name?: string; description?: string } = {};
  for (let i = 0; i < lines.length; i++) {
    const kv = /^(name|description):\s*(.*)$/.exec(lines[i]!);
    if (!kv) continue;
    const key = kv[1] as 'name' | 'description';
    let val = kv[2]!.trim();
    if (/^[>|][+-]?$/.test(val)) {
      const parts: string[] = [];
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1]!)) parts.push(lines[++i]!.trim());
      val = parts.join(' ');
    }
    val = val.replace(/^(["'])([\s\S]*)\1$/, '$2').trim();
    if (val && out[key] === undefined) out[key] = val;
  }
  return out;
}

export async function head(file: string): Promise<string | null> {
  try {
    const st = await lstat(file);
    if (!st.isFile()) return null; // a link or a folder is never followed
    const fh = await open(file, 'r');
    try {
      const buf = Buffer.alloc(4096);
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      return buf.subarray(0, bytesRead).toString('utf8');
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

export async function dirs(dir: string): Promise<string[]> {
  try {
    const ents = await readdir(dir, { withFileTypes: true });
    return ents.filter((e) => e.isDirectory() && !e.isSymbolicLink() && !SKIP.has(e.name)).map((e) => e.name);
  } catch {
    return [];
  }
}

async function skillsIn(base: string, origin: LocalSkill['origin'], plugin?: string): Promise<LocalSkill[]> {
  const out: LocalSkill[] = [];
  for (const d of await dirs(base)) {
    const text = await head(join(base, d, 'SKILL.md'));
    if (text === null) continue;
    const fm = parseFrontmatter(text);
    const row: LocalSkill = { name: (fm.name ?? d).slice(0, 80), description: (fm.description ?? '').slice(0, 500), origin, ...(plugin ? { plugin: plugin.slice(0, 80) } : {}) };
    skillFile.set(row, join(base, d, 'SKILL.md'));
    out.push(row);
  }
  return out;
}

/** Every `skills` folder under the plugins directory, up to MAX_DEPTH levels deep. The plugin is the folder just above `skills`. */
async function pluginSkills(root: string): Promise<LocalSkill[]> {
  const found: LocalSkill[] = [];
  const walk = async (dir: string, trail: string[], depth: number): Promise<void> => {
    if (depth > MAX_DEPTH || found.length >= MAX_SKILLS) return;
    for (const d of await dirs(dir)) {
      if (d === 'skills') {
        // .../<plugin>/[<version>/]skills: name the plugin after the nearest non-version folder.
        const label = [...trail].reverse().find((t) => !/^v?\d+(\.\d+)*([-+][\w.]+)?$|^[0-9a-f]{12,}$/.test(t)) ?? 'plugin';
        found.push(...(await skillsIn(join(dir, d), 'plugin', label)));
      } else await walk(join(dir, d), [...trail, d], depth + 1);
    }
  };
  await walk(root, [], 0);
  return found;
}

export async function discoverSkills(roots: DiscoverRoots): Promise<LocalSkillList> {
  const all: LocalSkill[] = [
    ...(roots.projectRoot ? await skillsIn(join(roots.projectRoot, '.claude', 'skills'), 'project') : []),
    ...(await skillsIn(join(roots.claudeHome, 'skills'), 'user')),
    ...(await pluginSkills(join(roots.claudeHome, 'plugins'))),
  ];
  // Plugin caches keep old versions side by side: one row per origin, plugin and name.
  const seen = new Set<string>();
  const skills = all.filter((s) => {
    const k = `${s.origin}/${s.plugin ?? ''}/${s.name}`;
    return seen.has(k) ? false : (seen.add(k), true);
  });
  skills.sort((a, b) => a.origin.localeCompare(b.origin) || (a.plugin ?? '').localeCompare(b.plugin ?? '') || a.name.localeCompare(b.name));
  return { skills: skills.slice(0, MAX_SKILLS), truncated: skills.length > MAX_SKILLS };
}
