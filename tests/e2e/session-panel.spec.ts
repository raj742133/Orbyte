// The session side panel in the real app: Environment rows, Instructions dialog writing CLAUDE.md, Memory dialog.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { cleanupTempDirs, makeTempDir } from '../fixtures/temp-dirs';

let app: ElectronApplication;
let page: Page;
let ws: string;
let base: string;

test.beforeEach(async () => {
  base = makeTempDir(join(tmpdir(), 'orbyte-e2e-sp-'));
  ws = join(base, 'fixture');
  const home = join(base, 'home');
  mkdirSync(ws);
  mkdirSync(home);
  writeFileSync(join(ws, 'README.md'), '# Fixture\n');
  const env = { ...process.env, ORBYTE_USER_DATA_DIR: join(base, 'userdata'), ORBYTE_E2E_WORKSPACE: ws, USERPROFILE: home, HOME: home } as Record<string, string>;
  delete env['ELECTRON_RENDERER_URL'];
  delete env['ELECTRON_RUN_AS_NODE'];
  app = await electron.launch({ args: ['.'], env });
  page = await app.firstWindow();
  await page.waitForSelector('.workbench');
});
test.afterEach(async () => {
  await app?.close();
});

test('Session panel: environment, instructions saved to CLAUDE.md, memory dialog', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  await page.getByRole('button', { name: 'More views' }).click(); // Changes moved into the rail's More menu
  await page.getByRole('menuitem', { name: 'Go to Changes' }).click();
  const panel = page.getByRole('region', { name: 'Session' });
  await expect(panel.getByText('This computer')).toBeVisible();
  await expect(panel.getByText('Background tasks')).toBeVisible();
  await page.screenshot({ path: join(base, 'session.png') });

  await panel.getByRole('button', { name: /Instructions/ }).click();
  const dlg = page.getByRole('dialog', { name: /Instructions for/ });
  await dlg.getByLabel('CLAUDE.md content').fill('# Rules\n- be brief\n');
  await dlg.getByRole('button', { name: 'Save' }).click();
  // expect.poll fails at once if the callback throws, so a not-yet-written file must read as ''.
  await expect.poll(() => { try { return readFileSync(join(ws, 'CLAUDE.md'), 'utf8'); } catch { return ''; } }).toContain('be brief');
  await page.screenshot({ path: join(base, 'instructions.png') });
  await page.keyboard.press('Escape');
  await expect(dlg).toHaveCount(0);

  await panel.getByRole('button', { name: 'Memory', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Memory' })).toBeVisible();
  console.log('SHOTS ' + base);
});

// Remove this file's temp dirs (workspace, user data) after the app has closed.
test.afterAll(() => cleanupTempDirs());
