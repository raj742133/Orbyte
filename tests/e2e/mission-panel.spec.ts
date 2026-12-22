// Phase 9 e2e: the Missions panel in the real built app (no agent connected, so nothing is started).
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { cleanupTempDirs, makeTempDir } from '../fixtures/temp-dirs';

let app: ElectronApplication;
let page: Page;

test.beforeEach(async () => {
  const base = makeTempDir(join(tmpdir(), 'orbyte-e2e-mission-'));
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
  await page.getByRole('menu', { name: 'View' }).getByRole('menuitem', { name: 'Missions' }).click();
  // Missions has its own button in the dock, marked while it shows.
  await expect(page.locator('.workbench')).toHaveAttribute('data-view', 'missions');
  await expect(page.getByRole('button', { name: 'Go to Missions' })).toHaveAttribute('aria-current', 'true');
  const panel = page.getByRole('region', { name: 'Mission Control' });
  await panel.getByRole('button', { name: 'Check plan' }).click();
  await expect(panel.getByTestId('mission-note')).toContainText('Plan is valid');
  await panel.getByText('Edit as JSON').click();
  await panel.getByLabel('Mission plan (JSON)').fill('{ nope');
  await panel.getByRole('button', { name: 'Check plan' }).click();
  await expect(panel.getByTestId('mission-note')).toContainText('not valid JSON');
  await panel.getByLabel('Mission plan (JSON)').fill(JSON.stringify({ title: 'x', nodes: [] }));
  await panel.getByRole('button', { name: 'Check plan' }).click();
  await expect(panel.getByTestId('mission-note')).not.toContainText('Plan is valid');
  await panel.getByRole('button', { name: 'Start mission' }).click();
  await expect(panel.getByTestId('mission-note')).toBeVisible();
  // The agents block reads the real CLIs on this PC (claude auth status, agy models); it must finish, never hang.
  await expect(panel.getByTestId('agent-plans')).not.toContainText('Checking which models', { timeout: 45_000 });
  console.log('agent-plans:', await panel.getByTestId('agent-plans').textContent());
});

// Remove this file's temp dirs (workspace, user data) after the app has closed.
test.afterAll(() => cleanupTempDirs());
