// UI tests, run against the Tauri app (rust/target/debug/orbyte.exe). Build first: `npm run build`, then
// `cargo build -p orbyte` in rust/. The specs use Playwright's Electron API; tests/e2e-tauri/patch.cjs answers it
// with the Tauri app (loaded into every test process through NODE_OPTIONS, set here).
import { resolve } from 'node:path';
import { defineConfig } from '@playwright/test';

const patch = `--require=${resolve(__dirname, 'tests/e2e-tauri/patch.cjs').replace(/\\/g, '/')}`;
if (!(process.env['NODE_OPTIONS'] ?? '').includes('patch.cjs')) {
  process.env['NODE_OPTIONS'] = [process.env['NODE_OPTIONS'], patch].filter(Boolean).join(' ');
}

export default defineConfig({
  testDir: 'tests',
  testMatch: ['e2e/**/*.spec.ts', 'e2e-tauri/**/*.spec.ts'],
  timeout: 60_000,
  workers: 1,
  reporter: 'list',
});
