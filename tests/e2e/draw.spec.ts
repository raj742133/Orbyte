// Draw tab in the built app: a standalone Excalidraw board. New drawing -> drawings/drawing-1.excalidraw on disk; the full menu
// (Open, command palette) is offered; nothing is blocked by the CSP.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { cleanupTempDirs, makeTempDir } from '../fixtures/temp-dirs';

let app: ElectronApplication;
let page: Page;
let ws: string;
const consoleLines: string[] = [];

test.beforeEach(async () => {
  const base = makeTempDir(join(tmpdir(), 'orbyte-e2e-draw-'));
  ws = join(base, 'fixture');
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, 'readme.txt'), 'hello');
  const env = { ...process.env, ORBYTE_USER_DATA_DIR: join(base, 'userdata'), ORBYTE_E2E_WORKSPACE: ws } as Record<string, string>;
  delete env['ELECTRON_RENDERER_URL'];
  delete env['ELECTRON_RUN_AS_NODE'];
  app = await electron.launch({ args: ['.'], env });
  page = await app.firstWindow();
  consoleLines.length = 0;
  page.on('console', (m) => consoleLines.push(m.text()));
  await page.waitForSelector('.workbench');
});
test.afterEach(async () => {
  await app?.close();
});

test('Draw tab creates a drawing in the project and offers the full Excalidraw menu', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  await page.getByRole('button', { name: 'Go to Board' }).click();
  await expect(page.getByText('No boards yet')).toBeVisible({ timeout: 10_000 });
  expect(existsSync(join(ws, 'drawings'))).toBe(false); // nothing is created until a drawing is made

  await page.getByRole('button', { name: 'New board' }).click();
  const file = join(ws, 'drawings', 'drawing-1.excalidraw');
  await expect.poll(() => existsSync(file), { timeout: 10_000 }).toBe(true);
  expect(JSON.parse(readFileSync(file, 'utf8')).type).toBe('excalidraw');
  await expect(page.locator('.excalidraw')).toBeVisible({ timeout: 20_000 });

  // The hamburger menu has the file actions that the editor's embedded board leaves out.
  await page.getByTestId('main-menu-trigger').click();
  await expect(page.locator('.excalidraw').getByRole('button', { name: /^Open/ })).toBeVisible();
  await expect(page.locator('.excalidraw').getByRole('button', { name: /Command palette/ })).toBeVisible();
  await expect(page.locator('.excalidraw').getByRole('button', { name: /Export image/ })).toBeVisible();
  await page.keyboard.press('Escape');

  // Templates stay reachable once the project has a board.
  await page.getByRole('button', { name: 'Templates', exact: true }).click();
  await page.locator('.draw-template[data-kind=flow]').click();
  const second = join(ws, 'drawings', 'drawing-2.excalidraw');
  await expect.poll(() => existsSync(second), { timeout: 10_000 }).toBe(true);
  expect(JSON.parse(readFileSync(second, 'utf8')).elements.length).toBeGreaterThan(5);
  await expect(page.locator('select.draw-select')).toHaveValue('drawing-2.excalidraw');
  await expect(page.locator('.draw-template')).toHaveCount(3);
  await expect(page.locator('.draw-template').first()).toBeHidden();
  expect(consoleLines.filter((l) => /Content Security Policy|Refused to/i.test(l))).toEqual([]);
});

// Remove this file's temp dirs (workspace, user data) after the app has closed.
test.afterAll(() => cleanupTempDirs());
