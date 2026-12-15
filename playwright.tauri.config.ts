// The Electron E2E specs run against the Rust/Tauri build. Run with:
//   cargo build -p orbyte (in rust/), npm run build, then
//   NODE_OPTIONS=--require=./tests/e2e-tauri/patch.cjs npx playwright test -c playwright.tauri.config.ts
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'tests',
  testMatch: ['e2e/**/*.spec.ts', 'e2e-tauri/**/*.spec.ts'],
  timeout: 60_000,
  workers: 1,
  reporter: 'list',
});
