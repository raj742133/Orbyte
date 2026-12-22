// File names mentioned in an agent's reply ("src/cart.ts:42", "cart.ts") matched against the project's real files, so
// only names that exist become links. Pure so it can be unit tested. The backend still checks every path it opens.
import { findPaths } from './term-links';

export interface FileIndex {
  byPath: Map<string, string>;
  /** File name -> path, or null when several files share the name. */
  byName: Map<string, string | null>;
}

const norm = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();

export function fileIndex(files: readonly string[]): FileIndex {
  const byPath = new Map<string, string>();
  const byName = new Map<string, string | null>();
  for (const f of files) {
    const n = norm(f);
    byPath.set(n, f);
    const name = n.slice(n.lastIndexOf('/') + 1);
    byName.set(name, byName.has(name) ? null : f);
  }
  return { byPath, byName };
}

/** The project file a reply means, with its line ("a.ts:3", "a.ts(3,1)", "a.ts#L3"); null when it isn't one. */
export function matchFile(raw: string, index: FileIndex): { path: string; line?: number } | null {
  const ref = raw.trim();
  if (!ref || ref.length > 400 || ref.includes('\n')) return null;
  const hash = /^(.*?)#L(\d+)(?:-L?\d+)?$/.exec(ref);
  let path = hash ? hash[1]! : ref;
  let line = hash ? Number(hash[2]) : undefined;
  let hit = index.byPath.get(norm(path));
  if (!hit && !hash) {
    // "a.ts:3-9" is a line range: keep its first line.
    const [p, ...more] = findPaths(ref.replace(/(:\d+)-\d+$/, '$1'));
    if (!p || more.length || p.start !== 0 || p.end !== ref.replace(/(:\d+)-\d+$/, '$1').length) return null;
    path = p.path;
    line = p.line;
    hit = index.byPath.get(norm(path));
  }
  if (!hit && !/[\\/]/.test(path)) hit = index.byName.get(norm(path)) ?? undefined;
  return hit ? { path: hit, ...(line ? { line } : {}) } : null;
}
