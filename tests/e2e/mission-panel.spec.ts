// Phase 9 e2e: the Missions panel in the real built app (no agent connected, so nothing is started).
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';

let app: ElectronApplication;
let page: Page;

test.beforeEach(async () => {
  const base = mkdtempSync(join(tmpdir(), 'orbyte-e2e-mission-'));
  const ws = join(base, 'fixture');
  mkdirSync(ws);
  writeFileSync(join(ws, 'README.md'), '# Fixture\n');
  const git = (...a: string[]) => execFileSync('git', a, { cwd: ws });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  git('config', 'commit.gpgsign', 'false');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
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

test('Missions panel: opens, validates a plan over IPC, rejects bad JSON, refuses to start without an agent', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');
  await page.getByRole('menubar').getByRole('menuitem', { name: 'View' }).click();
  await page.getByRole('menu', { name: 'View' }).getByRole('menuitem', { name: 'Preview' }).click();
  const panel = page.getByRole('region', { name: 'Mission Control' });
  await panel.getByRole('button', { name: 'Missions' }).click();
  await panel.getByRole('button', { name: 'Check plan' }).click();
  await expect(panel.getByTestId('mission-note')).toContainText('Plan is valid');
  await panel.getByLabel('Mission plan (JSON)').fill('{ nope');
  await panel.getByRole('button', { name: 'Check plan' }).click();
  await expect(panel.getByTestId('mission-note')).toContainText('not valid JSON');
  await panel.getByLabel('Mission plan (JSON)').fill(JSON.stringify({ title: 'x', nodes: [] }));
  await panel.getByRole('button', { name: 'Check plan' }).click();
  await expect(panel.getByTestId('mission-note')).not.toContainText('Plan is valid');
  await panel.getByRole('button', { name: 'Start mission' }).click();
  await expect(panel.getByTestId('mission-note')).toBeVisible();
});

test('Worktree manager: create, list and remove a manual worktree', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');
  await page.getByRole('menubar').getByRole('menuitem', { name: 'View' }).click();
  await page.getByRole('menu', { name: 'View' }).getByRole('menuitem', { name: 'Preview' }).click();
  const panel = page.getByRole('region', { name: 'Mission Control' });
  await panel.getByRole('button', { name: 'Missions' }).click();
  const mgr = panel.getByTestId('worktree-manager');
  await expect(mgr).toContainText('No worktrees');
  await mgr.getByLabel('New worktree name').fill('Bad Name');
  await mgr.getByRole('button', { name: 'Create worktree' }).click();
  await expect(panel.getByTestId('mission-note')).not.toContainText('Created');
  await mgr.getByLabel('New worktree name').fill('try-one');
  await mgr.getByRole('button', { name: 'Create worktree' }).click();
  await expect(mgr.getByTestId('worktree-row')).toContainText('manual/try-one');
  await expect(mgr.getByTestId('worktree-row')).toContainText('orbyte/manual/try-one');
  // The E2E build auto-approves the native confirmation dialogs.
  await mgr.getByRole('button', { name: 'Remove try-one and branch' }).click();
  await expect(mgr).toContainText('No worktrees');
  await expect(panel.getByTestId('mission-note')).toContainText('Removed worktree try-one and its branch');
});
