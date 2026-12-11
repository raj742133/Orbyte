// Tracked temp directories for tests. Every test file that needs a temp dir calls makeTempDir() instead of
// mkdtempSync(), and the directories are removed afterwards:
//   - vitest: tests/fixtures/vitest-temp-cleanup.ts (setupFiles) runs cleanupTempDirs() in an afterAll per file;
//   - Playwright specs: each spec ends with test.afterAll(() => cleanupTempDirs()), after the app has closed;
//   - tsx manual scripts and any run that dies early: the process 'exit' handler below.
// Thousands of orbyte-* dirs had accumulated in %TEMP% before this existed.
import { existsSync, mkdtempSync, rmSync } from 'node:fs';

// On globalThis, not module scope: vitest can load this module once for the setup file and again for the test file,
// and both copies must see the same set (a module-scoped Set left every dir behind).
const store = globalThis as typeof globalThis & { __orbyteTempDirs?: Set<string> };
const firstLoad = !store.__orbyteTempDirs;
const created = (store.__orbyteTempDirs ??= new Set<string>());

/** mkdtempSync(prefix), remembered for cleanupTempDirs(). */
export function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(prefix);
  created.add(dir);
  return dir;
}

/** Remove every tracked dir. Retries for Windows file locks (Electron, git, SQLite, ptys closing); never throws. */
export function cleanupTempDirs(): void {
  for (const dir of created) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      /* checked below */
    }
    // rmSync can return without error yet leave the dir when a file inside is still open (an unclosed SQLite db).
    if (existsSync(dir)) console.warn(`[temp-dirs] could not remove ${dir} (a file in it is probably still open)`);
    else created.delete(dir);
  }
}

if (firstLoad) {
  process.once('exit', () => {
    for (const dir of created) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* best effort at exit */
      }
    }
  });
}
