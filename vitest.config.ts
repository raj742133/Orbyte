import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  test: {
    include: ['tests/{unit,integration,security}/**/*.test.{ts,tsx}'],
    environment: 'node',
    passWithNoTests: true,
    setupFiles: ['tests/fixtures/vitest-temp-cleanup.ts'], // removes temp dirs made with makeTempDir() after each file
    maxWorkers: 4, // 12 parallel workers starved the spawn-heavy files (pty, proof, process-tree) on a 7.7 GB machine
    testTimeout: 30_000, // spawn-heavy tests (proof, terminal) starve under 50+ parallel workers on small machines
  },
});
