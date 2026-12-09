// break-ui: worst-case data swapped in at the IPC boundary (main-side handlers), never by editing markup.
// Each state is screenshotted at the minimum window size and at 200% zoom, and must not overflow horizontally.
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { cleanupTempDirs, makeTempDir } from '../fixtures/temp-dirs';

// Realistic, not random: the longest reasons db.ts actually produces, with a real Windows backup path.
const WORST_INFO = {
  version: '0.1.0-beta.12+build.20261106.a1b2c3d',
  platform: 'win32',
  safeMode: true,
  safeModeReason:
    'Migration 2 (add_workspace_index) failed: SQLITE_CORRUPT: database disk image is malformed. Backup: <userData>\\backups\\orbyte.v1-2026-11-06T08-27-41-512Z.sqlite.bak',
  startupMs: 12873,
};
const WORST_ERROR =
  'The app is in read-only safe mode. Settings cannot be changed until the database at <userData>\\orbyte.sqlite is repaired or restored from C:\\Users\\Aleksandra.Wisniewska-Kowalczyk\\AppData\\Roaming\\Orbyte\\backups.';

const STATES = {
  demo: null,
  worst: { info: WORST_INFO, updateError: WORST_ERROR },
  one: { info: { ...WORST_INFO, safeMode: false, safeModeReason: null, startupMs: 1 }, updateError: null },
  empty: { info: { ...WORST_INFO, version: '', safeMode: true, safeModeReason: '', startupMs: 0 }, updateError: '' },
} as const;

let app: ElectronApplication;
let page: Page;
test.afterEach(async () => app?.close());

async function boot(state: keyof typeof STATES) {
  const env = { ...process.env, ORBYTE_USER_DATA_DIR: makeTempDir(join(tmpdir(), 'orbyte-worst-')) } as Record<string, string>;
  delete env['ELECTRON_RENDERER_URL'];
  app = await electron.launch({ args: ['.'], env });
  page = await app.firstWindow();
  await page.waitForSelector('.workbench');
  const s = STATES[state];
  if (s) {
    await app.evaluate(({ ipcMain }, s) => {
      ipcMain.removeHandler('app:getInfo');
      ipcMain.handle('app:getInfo', () => ({ ok: true, data: s.info }));
      if (s.updateError !== null) {
        ipcMain.removeHandler('settings:update');
        ipcMain.handle('settings:update', () => ({ ok: false, code: 'SAFE_MODE', message: s.updateError }));
      }
    }, s);
    // The stubbed app info has no testRun flag, so mark the first-run tour as done to keep it from opening.
    await page.evaluate(() => localStorage.setItem('orbyte:onboarded', '1'));
    await page.reload();
    await page.waitForSelector('.workbench');
  }
}

async function noHorizontalOverflow() {
  const over = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('.statusbar, .statusbar *, .settings, .settings *, .topbar, .topbar *')]
      .filter((el) => {
        if (el.closest('.visually-hidden')) return false; // screen-reader text is clipped on purpose
        const cs = getComputedStyle(el);
        // Deliberate ellipsis is fine as long as a readable stub remains and the full text is on hover.
        if (el.scrollWidth <= el.clientWidth + 1 || cs.overflowX === 'auto') return false;
        return cs.textOverflow !== 'ellipsis' || el.clientWidth < 80 || !el.title;
      })
      .map((el) => `${el.tagName.toLowerCase()}.${el.className} ${el.scrollWidth}>${el.clientWidth}`),
  );
  expect(over).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
}

for (const state of Object.keys(STATES) as Array<keyof typeof STATES>) {
  for (const zoom of [1, 2]) {
    test(`${state} @ min window, zoom ${zoom}x`, async () => {
      await boot(state);
      await app.evaluate(({ BrowserWindow }, z) => {
        const w = BrowserWindow.getAllWindows()[0]!;
        w.setSize(720, 480);
        w.webContents.setZoomFactor(z);
      }, zoom);
      await page.waitForTimeout(200);
      await page.getByRole('button', { name: 'Settings' }).click();
      await page.getByRole('radio', { name: 'light' }).click();
      await page.waitForTimeout(150);
      await page.screenshot({ path: `test-results/break-ui/${state}-z${zoom}.png` });
      await noHorizontalOverflow();
    });
  }
}

// Remove this file's temp dirs (workspace, user data) after the app has closed.
test.afterAll(() => cleanupTempDirs());
