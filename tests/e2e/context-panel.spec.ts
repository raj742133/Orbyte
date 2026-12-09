// OUC e2e: the Project memory panel in the real app. HOME is redirected so the Claude Code hook never touches the real settings file.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { cleanupTempDirs, makeTempDir } from '../fixtures/temp-dirs';

let app: ElectronApplication;
let page: Page;
let home: string;

test.beforeEach(async () => {
  const base = makeTempDir(join(tmpdir(), 'orbyte-e2e-ctx-'));
  const ws = join(base, 'fixture');
  home = join(base, 'home');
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

test('Project memory: set up, review, hook preview/install/uninstall, all rendered', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  await page.getByRole('button', { name: 'More views' }).click(); // Changes moved into the rail's More menu
  await page.getByRole('menuitem', { name: 'Go to Changes' }).click();
  await page.getByRole('button', { name: 'Memory', exact: true }).click();
  const panel = page.getByRole('dialog', { name: 'Memory' }).getByRole('region', { name: 'Project memory' });
  await panel.getByRole('button', { name: 'Set up', exact: true }).click();
  await expect(panel.getByRole('button', { name: 'Check INBOX' })).toBeVisible({ timeout: 20_000 });
  await page.screenshot({ path: join(home, 'panel.png') });
  const approve = panel.getByRole('button', { name: 'Approve' });
  for (let n = await approve.count(); n > 0; n--) {
    await approve.first().dispatchEvent('click');
    await expect(approve).toHaveCount(n - 1);
  }
  await expect(panel.getByTestId('ctx-stale')).toBeVisible();
  await panel.getByRole('button', { name: 'Check INBOX' }).click();

  await panel.getByText('Claude Code session notes').click();
  const hook = panel.getByTestId('ctx-hook');
  await expect(hook).toContainText(home);
  page.on('dialog', (d) => void d.accept());
  await hook.getByRole('button', { name: 'Install hook' }).click();
  await expect(hook.getByRole('button', { name: 'Uninstall hook' })).toBeVisible();
  const settings = join(home, '.claude', 'settings.json');
  expect(existsSync(settings)).toBe(true);
  expect(readFileSync(settings, 'utf8')).toContain('orbyte-context-hook');
  await page.screenshot({ path: join(home, 'panel2.png') });
  await hook.getByRole('button', { name: 'Uninstall hook' }).click();
  await expect(hook.getByRole('button', { name: 'Install hook' })).toBeVisible();
  expect(existsSync(settings)).toBe(false);
  console.log('SHOTS ' + home);
});

// Remove this file's temp dirs (workspace, user data) after the app has closed.
test.afterAll(() => cleanupTempDirs());
