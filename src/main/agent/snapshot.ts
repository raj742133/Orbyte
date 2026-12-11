// Detects files an agent CLI changed by itself during a run (outside Orbyte's patch flow). The CLIs' own edit
// reporting is unverified, so this compares the folder before and after instead: path -> mtime + size.
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

const SKIP = new Set(['.git', 'node_modules', '.hg', '.svn']);
export const MAX_FILES = 20000;

/** `truncated` is set when the folder had more than MAX_FILES files, so only the first MAX_FILES were compared. */
export type Snapshot = Map<string, string> & { truncated?: boolean };

/** Bounded walk; links are not followed. Returns null-safe empty map on error. */
export async function snapshotTree(root: string): Promise<Snapshot> {
  const out: Snapshot = new Map();
  const walk = async (dir: string, rel: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.size >= MAX_FILES) {
        out.truncated = true;
        return;
      }
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!SKIP.has(e.name)) await walk(join(dir, e.name), r);
      } else if (e.isFile()) {
        try {
          const s = await stat(join(dir, e.name));
          out.set(r, `${s.mtimeMs}:${s.size}`);
        } catch {
          /* vanished */
        }
      }
    }
  };
  await walk(root, '');
  return out;
}

/** Paths added, changed or removed between two snapshots. */
export function changedPaths(before: Snapshot, after: Snapshot): string[] {
  const paths: string[] = [];
  for (const [p, v] of after) if (before.get(p) !== v) paths.push(p);
  for (const p of before.keys()) if (!after.has(p)) paths.push(p);
  return paths.sort();
}
