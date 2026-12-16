// vitest setupFiles entry: removes the temp dirs a test file made with makeTempDir(). Hooks run in 'stack' order
// (vitest default), so this afterAll runs after the file's own after-hooks.
import { afterAll } from 'vitest';
import { cleanupTempDirs } from './temp-dirs';

afterAll(() => {
  cleanupTempDirs();
});
