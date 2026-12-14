// Settings > Storage: what Orbyte keeps on disk, and a Clean up for the parts that are safe to delete. Only fixed
// folders inside userData are measured or removed; the renderer names an area id, never a path. The database, backups,
// skills, voice models and mission worktrees are shown but never cleaned here (they hold the user's work or downloads
// they chose; voice models have their own remove button).
import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

export const CLEANABLE = ['testArtifacts', 'updates', 'attachments', 'browserCache'] as const;
export type CleanableId = (typeof CLEANABLE)[number];

export interface StorageArea {
  id: string;
  label: string;
  detail: string;
  bytes: number;
  cleanable: boolean;
}

export async function dirSize(p: string, depth = 0): Promise<number> {
  try {
    const s = await stat(p);
    if (!s.isDirectory()) return s.size;
    if (depth > 12) return 0;
    let total = 0;
    for (const n of await readdir(p)) total += await dirSize(join(p, n), depth + 1);
    return total;
  } catch {
    return 0;
  }
}

/** Removes everything inside `dir` (not the folder itself). Errors on single entries (a file in use) are skipped. */
async function emptyDir(dir: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  for (const n of names) await rm(join(dir, n), { recursive: true, force: true }).catch(() => undefined);
}

export interface StorageDeps {
  userData: string;
  /** Chromium HTTP cache of the app's sessions: size and clear go through Electron's session API. */
  browserCache: { size: () => Promise<number>; clear: () => Promise<void> };
  /** Saved chat attachments: removes those past their TTL (the ones a chat may still show are kept). */
  purgeAttachments: () => Promise<number>;
}

export function createStorage(deps: StorageDeps) {
  const u = (n: string) => join(deps.userData, n);
  const usage = async (): Promise<StorageArea[]> => {
    const [tests, updates, attachments, cache, db, backups, voice, missions, skills] = await Promise.all([
      dirSize(u('test-artifacts')),
      dirSize(u('updates')),
      dirSize(u('attachments')),
      deps.browserCache.size().catch(() => 0),
      Promise.all(['orbyte.sqlite', 'orbyte.sqlite-wal', 'orbyte.sqlite-shm'].map((f) => dirSize(u(f)))).then((a) => a.reduce((x, y) => x + y, 0)),
      dirSize(u('backups')),
      dirSize(u('voice-models')),
      dirSize(u('mission-worktrees')),
      dirSize(u('skills')),
    ]);
    return [
      { id: 'testArtifacts', label: 'Test screenshots and traces', detail: 'Saved by the browser testing tools. Old ones are removed at startup anyway.', bytes: tests, cleanable: true },
      { id: 'updates', label: 'Downloaded updates', detail: 'Installers downloaded by Check for updates.', bytes: updates, cleanable: true },
      { id: 'attachments', label: 'Old chat attachments', detail: 'Files attached to chats more than 3 days ago.', bytes: attachments, cleanable: true },
      { id: 'browserCache', label: 'Browser cache', detail: 'Cached web pages and images. They download again when needed.', bytes: cache, cleanable: true },
      { id: 'database', label: 'Chats and settings', detail: 'Your chats, history and settings. Not cleaned here.', bytes: db, cleanable: false },
      { id: 'backups', label: 'Backups', detail: 'Copies made before risky changes. Not cleaned here.', bytes: backups, cleanable: false },
      { id: 'voiceModels', label: 'Voice models', detail: 'Remove them in Voice settings.', bytes: voice, cleanable: false },
      { id: 'missions', label: 'Mission worktrees', detail: 'Work in progress of missions. Not cleaned here.', bytes: missions, cleanable: false },
      { id: 'skills', label: 'Skills', detail: 'Installed skills. Not cleaned here.', bytes: skills, cleanable: false },
    ];
  };
  const clean = async (ids: readonly CleanableId[]): Promise<{ freed: number; areas: StorageArea[] }> => {
    const before = await usage();
    for (const id of new Set(ids)) {
      if (id === 'testArtifacts') await emptyDir(u('test-artifacts'));
      else if (id === 'updates') await emptyDir(u('updates'));
      else if (id === 'attachments') await deps.purgeAttachments().catch(() => 0);
      else if (id === 'browserCache') await deps.browserCache.clear().catch(() => undefined);
    }
    const areas = await usage();
    const sum = (a: StorageArea[]) => a.filter((x) => x.cleanable).reduce((t, x) => t + x.bytes, 0);
    return { freed: Math.max(0, sum(before) - sum(areas)), areas };
  };
  return { usage, clean };
}
