// Patch engine (Phase 4, blueprint §7). Pure matching/diff plus a staged-approval store.
// Rules: prepare() never touches disk; apply() needs an explicit approval and re-checks the base hash, so a stale
// patch is blocked by Workspace.write (CONFLICT). The diff is generated here, never taken from the model.
import { randomUUID } from 'node:crypto';
import { applyBlocks } from '../../shared/diff-blocks';
import { AppError } from '../errors';
import { sha256, type Workspace } from '../workspace';

export const MAX_PATCH_TEXT = 1024 * 1024; // per search/replace string
export const MAX_DIFF_LINES = 20_000; // LCS is O(n*m); refuse beyond this

export interface PatchOp {
  path: string;
  /** Exact text to find. Empty string means "create this file" (it must not exist). */
  search: string;
  replace: string;
}

const lf = (s: string) => s.replace(/\r\n/g, '\n');
const stripTrailing = (s: string) => s.split('\n').map((l) => l.replace(/[ \t]+$/, '')).join('\n');

function occurrences(hay: string, needle: string): number[] {
  const out: number[] = [];
  if (needle === '') return out;
  for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + 1)) out.push(i);
  return out;
}

/** Exact SEARCH match first; fallback ignores only trailing spaces/tabs per line and EOL style. Ambiguity is rejected. */
export function applySearchReplace(content: string, search: string, replace: string): string {
  if (search === '') throw new AppError('VALIDATION', 'SEARCH text is empty');
  if (search.length > MAX_PATCH_TEXT || replace.length > MAX_PATCH_TEXT) throw new AppError('TOO_LARGE', 'Patch text is too large');
  const text = lf(content);
  const s = lf(search);
  const exact = occurrences(text, s);
  if (exact.length > 1) throw new AppError('VALIDATION', `SEARCH text is ambiguous (${exact.length} matches)`);
  if (exact.length === 1) return text.slice(0, exact[0]) + lf(replace) + text.slice(exact[0]! + s.length);

  // Whitespace fallback: compare line-by-line with trailing whitespace stripped, then splice by line.
  const tl = text.split('\n');
  const sl = stripTrailing(s).split('\n');
  const hits: number[] = [];
  for (let i = 0; i + sl.length <= tl.length; i++) {
    if (sl.every((line, j) => tl[i + j]!.replace(/[ \t]+$/, '') === line)) hits.push(i);
  }
  if (hits.length === 0) throw new AppError('NOT_FOUND', 'SEARCH text was not found');
  if (hits.length > 1) throw new AppError('VALIDATION', `SEARCH text is ambiguous (${hits.length} matches)`);
  const at = hits[0]!;
  return [...tl.slice(0, at), ...lf(replace).split('\n'), ...tl.slice(at + sl.length)].join('\n');
}

/** Minimal unified-style diff (LCS over lines), generated in trusted code. */
export function makeDiff(path: string, before: string, after: string): string {
  const a = lf(before).split('\n');
  const b = lf(after).split('\n');
  if (a.length > MAX_DIFF_LINES || b.length > MAX_DIFF_LINES) throw new AppError('TOO_LARGE', 'File is too large to diff');
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--) dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
  const lines = [`--- a/${path}`, `+++ b/${path}`];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) (lines.push(` ${a[i]}`), i++, j++);
    else if (j < b.length && (i === a.length || dp[i]![j + 1]! >= dp[i + 1]![j]!)) lines.push(`+${b[j++]}`);
    else lines.push(`-${a[i++]}`);
  }
  return lines.join('\n');
}

export type PatchState = 'pending' | 'approved' | 'rejected' | 'applied' | 'failed' | 'reverted';

export interface StagedPatch {
  id: string;
  path: string;
  /** Hash of the file when the patch was prepared; null when creating. */
  baseHash: string | null;
  /** Checkpoint: the file's content before the patch; null when the patch created the file. */
  before: string | null;
  newContent: string;
  newHash: string;
  diff: string;
  state: PatchState;
  error?: string;
}

export interface PatchEngine {
  prepare(op: PatchOp): Promise<StagedPatch>;
  approve(id: string): StagedPatch;
  reject(id: string): StagedPatch;
  apply(id: string): Promise<StagedPatch>;
  /** Keeps only some change blocks of a pending patch (per-hunk accept); the rest of the file stays as it was. */
  narrow(id: string, keep: readonly number[]): StagedPatch;
  /** Restores the checkpoint of an applied patch; refuses if the file changed since (CONFLICT). */
  revert(id: string): Promise<StagedPatch>;
  get(id: string): StagedPatch;
}

/** Creates the missing folders above a new file, one level at a time through the workspace policy (so every level is path-checked). */
async function ensureParents(ws: Workspace, rel: string): Promise<void> {
  const parts = rel.split(/[\\/]/).filter(Boolean).slice(0, -1);
  let cur = '';
  for (const part of parts) {
    cur = cur === '' ? part : `${cur}/${part}`;
    try {
      await ws.mkdir(cur);
    } catch (err) {
      if (!(err instanceof AppError) || err.code !== 'CONFLICT') throw err; // CONFLICT = it already exists
    }
  }
}

export function createPatchEngine(ws: Workspace, newId: () => string = randomUUID): PatchEngine {
  const staged = new Map<string, StagedPatch>();
  const get = (id: string): StagedPatch => {
    const p = staged.get(id);
    if (!p) throw new AppError('NOT_FOUND', 'Patch not found');
    return p;
  };

  async function prepare(op: PatchOp): Promise<StagedPatch> {
    let before = '';
    let baseHash: string | null = null;
    let exists = true;
    try {
      const f = await ws.read(op.path); // enforces workspace policy and size/binary limits
      before = f.content;
      baseHash = f.hash;
    } catch (err) {
      if (!(err instanceof AppError) || err.code !== 'NOT_FOUND') throw err;
      exists = false;
    }
    let after: string;
    if (op.search === '') {
      if (exists) throw new AppError('CONFLICT', 'Cannot create: the file already exists');
      if (op.replace.length > MAX_PATCH_TEXT) throw new AppError('TOO_LARGE', 'Patch text is too large');
      after = lf(op.replace);
    } else {
      if (!exists) throw new AppError('NOT_FOUND', 'File not found');
      after = applySearchReplace(before, op.search, op.replace);
    }
    const p: StagedPatch = {
      id: newId(),
      path: op.path,
      baseHash,
      before: exists ? before : null,
      newContent: after,
      newHash: sha256(Buffer.from(after)),
      diff: makeDiff(op.path, before, after),
      state: 'pending',
    };
    staged.set(p.id, p);
    return { ...p };
  }

  function transition(id: string, from: PatchState, to: PatchState): StagedPatch {
    const p = get(id);
    if (p.state !== from) throw new AppError('VALIDATION', `Patch is ${p.state}, not ${from}`);
    p.state = to;
    return { ...p };
  }

  async function apply(id: string): Promise<StagedPatch> {
    const p = get(id);
    if (p.state !== 'approved') throw new AppError('PERMISSION_DENIED', `Patch is ${p.state}; it must be approved first`);
    p.state = 'applied'; // claim first so a double apply cannot write twice
    try {
      if (p.baseHash === null) await ensureParents(ws, p.path); // a new file in a new folder (docs/x.excalidraw) must not fail
      await ws.write(p.path, p.newContent, p.baseHash);
    } catch (err) {
      p.state = 'failed';
      p.error = err instanceof Error ? err.message : String(err);
      throw err;
    }
    return { ...p };
  }

  async function revert(id: string): Promise<StagedPatch> {
    const p = get(id);
    if (p.state !== 'applied') throw new AppError('VALIDATION', `Patch is ${p.state}, not applied`);
    const now = await ws.read(p.path); // throws NOT_FOUND if the user already deleted it
    if (now.hash !== p.newHash) throw new AppError('CONFLICT', `${p.path} changed after the agent wrote it; not reverting`);
    if (p.before === null) await ws.remove(p.path);
    else await ws.write(p.path, p.before, p.newHash);
    p.state = 'reverted';
    return { ...p };
  }

  function narrow(id: string, keep: readonly number[]): StagedPatch {
    const p = get(id);
    if (p.state !== 'pending') throw new AppError('VALIDATION', `Patch is ${p.state}, not pending`);
    const full = makeDiff(p.path, p.before ?? '', p.newContent);
    const eol = p.newContent.includes('\r\n') ? '\r\n' : '\n';
    const after = applyBlocks(full, new Set(keep), eol);
    p.newContent = after;
    p.newHash = sha256(Buffer.from(after));
    p.diff = makeDiff(p.path, p.before ?? '', after);
    return { ...p };
  }

  return { prepare, revert, narrow, approve: (id) => transition(id, 'pending', 'approved'), reject: (id) => transition(id, 'pending', 'rejected'), apply, get: (id) => ({ ...get(id) }) };
}
