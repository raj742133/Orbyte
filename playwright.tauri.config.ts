// The Electron E2E specs run against the Rust/Tauri build. Run with:
//   cargo build -p orbyte (in rust/), npm run build, then
//   NODE_OPTIONS=--require=./tests/e2e-tauri/patch.cjs npx playwright test -c playwright.tauri.config.ts
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'tests',
  testMatch: ['e2e/**/*.spec.ts', 'e2e-tauri/**/*.spec.ts'],
  // Electron-only shell checks (app://orbyte origin, webPreferences, a second BrowserWindow, Electron's navigation
  // probe). tests/e2e-tauri/shell-tauri.spec.ts covers the same guarantees on the Tauri build.
  grepInvert: /#1 launches the shell from app:\/\/orbyte|#2 renderer is isolated|#4 window\.open is denied|#11 IPC from a second window/,
  timeout: 60_000,
  workers: 1,
  reporter: 'list',
});
