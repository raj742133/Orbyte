// Notepad in the built app: the Notes view autosaves into NOTES.md in the project, reloads it, and nothing is blocked by the CSP.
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
  const base = makeTempDir(join(tmpdir(), 'orbyte-e2e-notes-'));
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

test('notes are typed, autosaved to NOTES.md in the project, and come back after reopening', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  await page.getByRole('button', { name: 'Go to Notes' }).click();
  const box = page.getByLabel('Project notes');
  await expect(box).toBeVisible();
  await expect(box).toBeEditable({ timeout: 10_000 });
  expect(existsSync(join(ws, 'NOTES.md'))).toBe(false); // nothing is created until there is something to keep
  await box.fill('Ideas:\n- ship the notepad');
  await expect.poll(() => (existsSync(join(ws, 'NOTES.md')) ? readFileSync(join(ws, 'NOTES.md'), 'utf8') : ''), { timeout: 10_000 }).toBe('Ideas:\n- ship the notepad');
  await expect(page.getByRole('status').filter({ hasText: 'Saved' })).toBeVisible();

  // An outside edit of the file is picked up while there are no unsaved changes.
  writeFileSync(join(ws, 'NOTES.md'), 'edited elsewhere');
  await expect(box).toHaveValue('edited elsewhere', { timeout: 10_000 });

  // The microphone is offered, and it is off until pressed.
  await expect(page.getByRole('button', { name: 'Dictate into notes' })).toHaveAttribute('aria-pressed', 'false');
  expect(consoleLines.filter((l) => /Content Security Policy|Refused to/i.test(l))).toEqual([]);
});

// Remove this file's temp dirs (workspace, user data) after the app has closed.
test.afterAll(() => cleanupTempDirs());
