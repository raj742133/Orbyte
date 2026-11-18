import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  test: {
    include: ['tests/{unit,integration,security}/**/*.test.{ts,tsx}'],
    environment: 'node',
    passWithNoTests: true,
    testTimeout: 30_000, // spawn-heavy tests (proof, terminal) starve under 50+ parallel workers on small machines
  },
});
