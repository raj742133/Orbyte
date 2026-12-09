// IDE layout project tabs: right-click a tab, pick a colour, and the tab shows it as its dot and the stripe under it; the
// choice is kept (localStorage, by folder name) across a reload. No network, no CLI.
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { cleanupTempDirs, makeTempDir } from '../fixtures/temp-dirs';

let app: ElectronApplication;
let page: Page;

test.beforeEach(async () => {
  const base = makeTempDir(join(tmpdir(), 'orbyte-e2e-color-'));
  const ws = join(base, 'fixture');
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, 'readme.txt'), 'hello');
  const env = { ...process.env, ORBYTE_USER_DATA_DIR: join(base, 'userdata'), ORBYTE_E2E_WORKSPACE: ws } as Record<string, string>;
  delete env['ELECTRON_RENDERER_URL'];
  delete env['ELECTRON_RUN_AS_NODE'];
  app = await electron.launch({ args: ['.'], env });
  page = await app.firstWindow();
  await page.waitForSelector('.workbench');
});
test.afterEach(async () => {
  await app?.close();
});

const openFolder = async () => {
  await page.waitForSelector('.workbench');
  await page.waitForTimeout(1000);
  if (!(await page.locator('.explorer-root').count())) await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');
};

const GREEN = '#3ecf8e';
const GREEN_RGB = 'rgb(62, 207, 142)';

test('a project tab colour from the right-click menu shows as the dot and stripe, and survives a reload', async () => {
  await expect(page.locator('.workbench')).toHaveAttribute('data-layout', 'ide');
  await openFolder();
  const tab = page.locator('.project-tab').filter({ hasText: 'fixture' });
  await expect(tab).toHaveCount(1);
  await expect(tab).not.toHaveAttribute('data-colored', '');

  await tab.click({ button: 'right' });
  const menu = page.getByRole('menu', { name: 'Colour for fixture' });
  await expect(menu).toBeVisible();
  await menu.getByRole('menuitemradio', { name: `Colour ${GREEN}` }).click();
  await expect(menu).toHaveCount(0);

  const check = async () => {
    const t = page.locator('.project-tab').filter({ hasText: 'fixture' });
    await expect(t).toHaveAttribute('data-colored', '');
    await expect.poll(() => t.evaluate((e) => getComputedStyle(e).getPropertyValue('--proj-color').trim())).toBe(GREEN);
    await expect.poll(() => t.locator('.project-dot').evaluate((e) => getComputedStyle(e).backgroundColor)).toBe(GREEN_RGB);
    await expect.poll(() => t.evaluate((e) => getComputedStyle(e).boxShadow)).toContain(GREEN_RGB);
  };
  await check();

  await page.reload();
  await openFolder();
  await check();

  // The menu shows the stored choice; "No colour" removes it.
  await page.locator('.project-tab').filter({ hasText: 'fixture' }).click({ button: 'right' });
  await expect(page.getByRole('menuitemradio', { name: `Colour ${GREEN}` })).toHaveAttribute('aria-checked', 'true');
  await page.getByRole('menuitem', { name: 'No colour' }).click();
  await expect(page.locator('.project-tab').filter({ hasText: 'fixture' })).not.toHaveAttribute('data-colored', '');
});

test.afterAll(() => cleanupTempDirs());
