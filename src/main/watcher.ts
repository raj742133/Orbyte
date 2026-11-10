// Workspace change watcher. Rationale (project rule 15): the Explorer and Source Control were stale after the agent,
// a terminal or another tool changed files. One recursive fs.watch on the open root, debounced, tells the renderer
// "something changed" (no paths, no content), and the renderer re-lists and re-reads git status through the normal
// validated IPC. Costs: one OS handle per workspace; node_modules and most of .git are ignored to bound the noise.
// It grants nothing: the event carries no data and reading still goes through the workspace policy.
import { watch, type FSWatcher } from 'node:fs';

const DEBOUNCE_MS = 250;

/** True when a change at this workspace-relative path could alter the file tree or git status. */
export function isRelevant(filename: string | null): boolean {
  if (!filename) return true; // the platform did not say what changed: assume something did
  const parts = filename.split(/[\\/]/);
  if (parts.includes('node_modules')) return false;
  if (parts[0] === '.git') {
    // Only the files that move status: the index, HEAD and refs. Objects, logs and lock files are noise.
    const name = parts[1] ?? '';
    return name === 'index' || name === 'HEAD' || name === 'refs';
  }
  return true;
}

export interface WorkspaceWatcher {
  close(): void;
}

export function watchWorkspace(root: string, onChange: () => void): WorkspaceWatcher {
  let timer: NodeJS.Timeout | null = null;
  let w: FSWatcher | null = null;
  const fire = () => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      onChange();
    }, DEBOUNCE_MS);
  };
  try {
    w = watch(root, { recursive: true, persistent: false }, (_event, filename) => {
      if (isRelevant(filename === null ? null : String(filename))) fire();
    });
    w.on('error', () => w?.close()); // a deleted root or a platform limit must not crash the app
  } catch {
    w = null; // recursive watching unsupported here: the Explorer simply stays manual
  }
  return {
    close() {
      if (timer) clearTimeout(timer);
      timer = null;
      w?.close();
      w = null;
    },
  };
}
