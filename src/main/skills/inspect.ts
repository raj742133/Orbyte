// Static inspection of an unpacked archive. Reads bytes only: nothing here executes, imports or installs anything.
// Everything it reports comes from untrusted content, so every string is length-capped and shown as a claim.
import { createHash } from 'node:crypto';
import { AppError } from '../errors';
import type { Archive, ArchiveFile } from './archive';

export const MANIFEST_NAME = '.orbyte-skill.json';
export const MAX_SKILL_FILES = 500;
export const MAX_SKILL_BYTES = 10 * 1024 * 1024;

export interface Candidate {
  name: string;
  /** Folder inside the repository; '' for the root. */
  path: string;
  description: string;
  requestedTools: string[];
  scripts: string[];
  hosts: string[];
  /** Paths are relative to the skill folder. */
  files: { path: string; sha256: string; bytes: number; data: Buffer }[];
  bytes: number;
  checksum: string;
}

export interface Inspection {
  candidates: Candidate[];
  others: { kind: 'mcp-server' | 'cli-tool' | 'ide-extension' | 'template'; path: string }[];
  warnings: string[];
}

export const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

/** One checksum for a whole file set, independent of file order. */
export function treeChecksum(files: { path: string; sha256: string }[]): string {
  const h = createHash('sha256');
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : 1))) h.update(`${f.path}\0${f.sha256}\n`);
  return h.digest('hex');
}

const NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;
export function slug(raw: string): string | null {
  const s = raw.toLowerCase().trim().replace(/[^a-z0-9._-]+/g, '-').replace(/\.{2,}/g, '.').replace(/^[-._]+|[-._]+$/g, '').slice(0, 63).replace(/[-._]+$/, '');
  return NAME.test(s) ? s : null;
}

const unquote = (v: string) => v.trim().replace(/^(['"])(.*)\1$/, '$2').trim();

/** Reads the few top-level frontmatter keys we show. Not a YAML parser; anything it cannot read is left out. */
export function frontmatter(text: string): { name?: string; description?: string; tools: string[] } {
  const m = /^﻿?---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/.exec(text);
  const out: { name?: string; description?: string; tools: string[] } = { tools: [] };
  if (!m) return out;
  const lines = m[1]!.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(lines[i]!);
    if (!kv) continue;
    const key = kv[1]!.toLowerCase();
    let value = kv[2]!;
    const list: string[] = [];
    while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1]!)) {
      const next = lines[++i]!.trim();
      if (next.startsWith('- ')) list.push(unquote(next.slice(2)));
      else value += ` ${next}`;
    }
    value = unquote(value.replace(/^[>|][+-]?\s*/, ''));
    if (key === 'name') out.name = value.slice(0, 100);
    else if (key === 'description') out.description = value.slice(0, 500);
    else if (key === 'allowed-tools' || key === 'tools') {
      const inline = value.replace(/^\[|\]$/g, '').split(',').map(unquote).filter(Boolean);
      out.tools = [...list, ...inline].map((t) => t.slice(0, 80)).slice(0, 50);
    }
  }
  return out;
}

const SCRIPT_EXT = /\.(sh|bash|zsh|fish|ps1|psm1|bat|cmd|py|js|mjs|cjs|ts|rb|pl|php|lua|exe|dll|so|dylib|jar|wasm|msi|vbs|scr|com)$/i;
const HOOKS = ['preinstall', 'install', 'postinstall', 'prepare', 'prepublish', 'preuninstall', 'postuninstall'];
const isText = (b: Buffer) => !b.subarray(0, 4096).includes(0);

function parseJson(b: Buffer): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(b.toString('utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function scriptsIn(files: { path: string; data: Buffer }[]): string[] {
  const out: string[] = [];
  for (const f of files) {
    if (SCRIPT_EXT.test(f.path)) out.push(f.path);
    else if (f.data.subarray(0, 2).toString('latin1') === '#!') out.push(`${f.path} (shebang)`);
    if (/(^|\/)package\.json$/.test(f.path)) {
      const s = parseJson(f.data)?.['scripts'];
      if (s && typeof s === 'object') for (const h of HOOKS) if (h in s) out.push(`${f.path}: ${h} hook`);
    }
  }
  return out.map((s) => s.slice(0, 300)).slice(0, 100);
}

function hostsIn(files: { path: string; data: Buffer }[]): string[] {
  const hosts = new Set<string>();
  for (const f of files) {
    if (!isText(f.data)) continue;
    for (const m of f.data.toString('utf8').matchAll(/\b(?:https?|wss?|ftp):\/\/([a-z0-9](?:[a-z0-9.-]{0,252}[a-z0-9])?)/gi)) {
      hosts.add(m[1]!.toLowerCase());
      if (hosts.size >= 50) return [...hosts].sort();
    }
  }
  return [...hosts].sort();
}

function others(files: ArchiveFile[]): Inspection['others'] {
  const out: Inspection['others'] = [];
  for (const f of files) {
    const base = f.path.slice(f.path.lastIndexOf('/') + 1).toLowerCase();
    if (base === '.mcp.json' || base === 'mcp.json') out.push({ kind: 'mcp-server', path: f.path });
    else if (base.endsWith('.vsix')) out.push({ kind: 'ide-extension', path: f.path });
    else if (base === 'cookiecutter.json' || base === 'template.json' || base === 'copier.yml') out.push({ kind: 'template', path: f.path });
    else if (base === 'package.json') {
      const j = parseJson(f.data);
      const engines = j?.['engines'];
      if (engines && typeof engines === 'object' && 'vscode' in engines) out.push({ kind: 'ide-extension', path: f.path });
      else if (j && 'bin' in j) out.push({ kind: 'cli-tool', path: f.path });
    } else if (base === 'pyproject.toml' && /^\s*\[project\.scripts\]/m.test(f.data.toString('utf8'))) out.push({ kind: 'cli-tool', path: f.path });
    if (out.length >= 50) break;
  }
  return out;
}

/** `subdir` ('' for everything) limits which skills are offered. `repo` is the fallback name for a root-level skill. */
export function inspectArchive(archive: Archive, repo: string, subdir = ''): Inspection {
  const warnings: string[] = [];
  if (archive.skipped.length) warnings.push(`${archive.skipped.length} large file${archive.skipped.length === 1 ? '' : 's'} (over 2 MB) will not be installed: ${archive.skipped.slice(0, 3).join(', ')}${archive.skipped.length > 3 ? ', …' : ''}.`);
  if (archive.hasSubmodules) warnings.push('This repository uses git submodules. They are not downloaded and are not part of the install.');
  const within = (dir: string, p: string) => dir === '' || p.startsWith(`${dir}/`);
  const candidates: Candidate[] = [];
  const names = new Set<string>();

  const skillFiles = archive.files.filter((f) => /(^|\/)SKILL\.md$/.test(f.path)).sort((a, b) => a.path.length - b.path.length);
  for (const sf of skillFiles) {
    const dir = sf.path === 'SKILL.md' ? '' : sf.path.slice(0, -'/SKILL.md'.length);
    if (subdir && dir !== subdir && !within(subdir, dir)) continue;
    if (candidates.length >= 50) {
      warnings.push('More than 50 skills found; only the first 50 are listed.');
      break;
    }
    const fm = frontmatter(sf.data.toString('utf8'));
    const name = slug(fm.name ?? '') ?? slug(dir ? dir.slice(dir.lastIndexOf('/') + 1) : repo);
    if (!name || names.has(name)) {
      warnings.push(`Skipped the skill in "${dir || '/'}": ${name ? `another skill here is also named "${name}"` : 'it has no usable name'}.`.slice(0, 300));
      continue;
    }
    const raw = archive.files.filter((f) => within(dir, f.path)).map((f) => ({ path: dir ? f.path.slice(dir.length + 1) : f.path, data: f.data }));
    const kept = raw.filter((f) => f.path.toLowerCase() !== MANIFEST_NAME);
    const bytes = kept.reduce((n, f) => n + f.data.length, 0);
    if (kept.length > MAX_SKILL_FILES || bytes > MAX_SKILL_BYTES) {
      warnings.push(`Skipped "${name}": it is larger than a skill may be (${kept.length} files, ${bytes} bytes).`);
      continue;
    }
    names.add(name);
    const files = kept.map((f) => ({ path: f.path, sha256: sha256(f.data), bytes: f.data.length, data: f.data }));
    candidates.push({
      name,
      path: dir,
      description: fm.description ?? '',
      requestedTools: fm.tools,
      scripts: scriptsIn(kept),
      hosts: hostsIn(kept),
      files,
      bytes,
      checksum: treeChecksum(files),
    });
  }
  if (subdir && !archive.files.some((f) => within(subdir, f.path))) throw new AppError('NOT_FOUND', 'That folder does not exist in the repository at this revision.');
  return { candidates, others: others(archive.files), warnings: warnings.slice(0, 20) };
}
