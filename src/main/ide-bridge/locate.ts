// Maps an absolute path from the Claude Code CLI to an open Orbyte project, through the workspace policy. A diff the
// user accepts lets the CLI write that file, so the write rules apply (no links/junctions, no .git), not just reads.
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { AppError } from '../errors';
import { createWorkspacePolicy, isInside } from '../fs-policy';
import type { Located } from './server';

export interface ProjectRoot {
  id: string;
  /** Canonical workspace root, or null when the project has no folder open. */
  root: string | null;
  read(rel: string): Promise<{ content: string }>;
}

const outside = () => new AppError('PATH_REJECTED', 'The file is not inside a folder open in Orbyte');

function toRelative(abs: string, projects: readonly ProjectRoot[]): { p: ProjectRoot; root: string; rel: string } {
  if (!isAbsolute(abs)) throw outside();
  const full = resolve(abs);
  // The longest matching root wins (a project opened inside another project's folder).
  const hits = projects.filter((p): p is ProjectRoot & { root: string } => !!p.root && isInside(p.root, full)).sort((a, b) => b.root.length - a.root.length);
  const p = hits[0];
  if (!p) throw outside();
  const rel = relative(p.root, full).split(sep).join('/');
  if (!rel) throw outside();
  return { p, root: p.root, rel };
}

export async function locateForDiff(abs: string, projects: readonly ProjectRoot[]): Promise<Located> {
  const { p, root, rel } = toRelative(abs, projects);
  await createWorkspacePolicy(root).resolveForWrite(rel);
  let base: string | null;
  try {
    base = (await p.read(rel)).content;
  } catch (err) {
    if (err instanceof AppError && err.code === 'NOT_FOUND') base = null;
    else throw err;
  }
  return { projectId: p.id, path: rel, base };
}

/** Absolute path (canonical) and text of a workspace file, for selection notifications. */
export async function resolveForSelection(project: ProjectRoot, rel: string): Promise<{ abs: string; content: string }> {
  if (!project.root) throw new AppError('NO_WORKSPACE', 'No folder is open');
  const { abs } = await createWorkspacePolicy(project.root).resolveForRead(rel);
  return { abs, content: (await project.read(rel)).content };
}
