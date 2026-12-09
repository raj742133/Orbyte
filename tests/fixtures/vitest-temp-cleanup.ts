// vitest setupFiles entry: removes the temp dirs a test file made with makeTempDir(). Hooks run in 'stack' order
// (vitest default), so this afterAll runs after the file's own after-hooks have closed ptys and runners.
//
// Many tests open a real SQLite file in a temp dir and never close it; on Windows an open file keeps its directory
// alive, so rmSync silently leaves it. openDatabase is wrapped here (behaviour unchanged) to remember each handle,
// and any still open are closed before the dirs are removed.
import { afterAll, vi } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { cleanupTempDirs } from './temp-dirs';

const openDbs = new Set<DatabaseSync>();

vi.mock('../../src/main/persistence/db', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../src/main/persistence/db')>();
  return {
    ...mod,
    openDatabase: (...args: Parameters<typeof mod.openDatabase>) => {
      const r = mod.openDatabase(...args);
      if (r.db) openDbs.add(r.db);
      return r;
    },
  };
});

afterAll(() => {
  for (const db of openDbs) {
    try {
      if (db.isOpen) db.close();
    } catch {
      /* already closed */
    }
  }
  openDbs.clear();
  cleanupTempDirs();
});
