// Workspace path policy (SECURITY R1, R2, P2-1, P2-2). Every renderer-supplied path goes through here.
// Paths from the renderer are always workspace-relative, '/'-separated. Fail closed on anything odd.
import { realpath as realpathCb } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { AppError } from './errors';

// fs/promises has no realpath.native; the native variant expands 8.3 short names and junctions (P2-2).
const realpath = { native: promisify(realpathCb.native) };

const IS_WIN = process.platform === 'win32';
const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(\..*)?$/i;
export const MAX_REL_PATH = 1024;
const MAX_SEGMENTS = 64;

const isGitDir = (segment: string) => segment.toLowerCase() === '.git';

const reject = (why: string): never => {
  throw new AppError('PATH_REJECTED', `Path rejected: ${why}`);
};

/** Split and vet a workspace-relative path. '' means the workspace root. */
export function splitRelative(rel: string): string[] {
  if (typeof rel !== 'string') return reject('not a string');
  if (rel.length > MAX_REL_PATH) return reject('too long');
  if (rel === '') return [];
  if (/[\0-\x1f]/.test(rel)) return reject('control character');
  if (rel.startsWith('/') || rel.startsWith('\\')) return reject('absolute or UNC path');
  if (/^[a-zA-Z]:/.test(rel)) return reject('drive path');
  const parts = rel.split(/[\\/]/);
  if (parts.length > MAX_SEGMENTS) return reject('too deep');
  for (const p of parts) {
    if (p === '' || p === '.' || p === '..') return reject('empty, "." or ".." segment');
    if (p.includes(':')) return reject('":" in segment (drive or alternate data stream)');
    if (/[<>"|?*]/.test(p)) return reject('reserved character');
    if (/[. ]$/.test(p)) return reject('trailing dot or space');
    if (RESERVED.test(p)) return reject('reserved device name');
  }
  return parts;
}

/** Case-insensitive on Windows; separator-aware so C:\ws does not contain C:\ws2. */
export function isInside(root: string, candidate: string): boolean {
  const norm = (s: string) => (IS_WIN ? s.toLowerCase() : s);
  const r = norm(root.endsWith(sep) ? root : root + sep);
  const c = norm(candidate);
  return c === r.slice(0, -1) || c.startsWith(r);
}

async function exists(p: string): Promise<boolean> {
  try {
    await lstat(p);
    return true;
  } catch {
    return false;
  }
}

export interface Resolved {
  /** Absolute canonical path (nearest existing ancestor realpath + remaining segments). */
  abs: string;
  /** True when the full path exists. */
  exists: boolean;
}

export interface WorkspacePolicy {
  readonly root: string;
  /** For reads: links are allowed only if they resolve inside the root. */
  resolveForRead(rel: string): Promise<Resolved>;
  /** For writes: no symlinks/junctions anywhere on the path (v1 rule), and inside the root. */
  resolveForWrite(rel: string): Promise<Resolved>;
}

/** `root` must already be a canonical absolute path (see openWorkspaceRoot). */
export function createWorkspacePolicy(root: string): WorkspacePolicy {
  async function resolve(rel: string, forWrite: boolean): Promise<Resolved> {
    const parts = splitRelative(rel);
    // Nearest existing ancestor (P2-1): never fall back to an unresolved path.
    let i = parts.length;
    while (i > 0 && !(await exists(join(root, ...parts.slice(0, i))))) i--;
    const lexical = join(root, ...parts.slice(0, i));
    let real: string;
    try {
      real = await realpath.native(lexical);
    } catch {
      return reject('could not be resolved');
    }
    if (!isInside(root, real)) return reject('outside the workspace');
    // realpath.native expands links, junctions and 8.3 names (P2-2). Any difference means a reparse
    // point or short name is on the path: refuse for writes (R2).
    if (forWrite && (IS_WIN ? real.toLowerCase() !== lexical.toLowerCase() : real !== lexical)) {
      return reject('writes through links, junctions or short names are not allowed');
    }
    const abs = join(real, ...parts.slice(i));
    // Git metadata is read-only from the editor: a written .git/config could add filters or hooks
    // that Git runs later. Checked on both the requested and the canonical segments.
    if (forWrite && [...parts, ...relative(root, abs).split(sep)].some(isGitDir)) {
      return reject('Git metadata (.git) cannot be modified from the editor');
    }
    return { abs, exists: i === parts.length };
  }
  return {
    root,
    resolveForRead: (rel) => resolve(rel, false),
    resolveForWrite: (rel) => resolve(rel, true),
  };
}

/** Canonicalize a user-chosen workspace folder. Rejects UNC and device paths. */
export async function openWorkspaceRoot(dir: string): Promise<string> {
  if (IS_WIN && (dir.startsWith('\\\\') || dir.startsWith('//'))) reject('network and device paths are not supported');
  let real: string;
  try {
    real = await realpath.native(dir);
  } catch {
    return reject('folder not found');
  }
  if (IS_WIN && real.startsWith('\\\\')) reject('network and device paths are not supported');
  const st = await lstat(real);
  if (!st.isDirectory()) reject('not a folder');
  return real;
}
