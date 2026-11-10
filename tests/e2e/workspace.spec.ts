// TESTING.md Phase 2 E2E: fixture edit + save, Git diff, terminal process cleanup, path security, in the built app.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import type { OrbyteBridge } from '../../src/shared/ipc/api';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=Orbyte E2E', '-c', 'user.email=e2e@orbyte.invalid', '-c', 'core.autocrlf=false', ...args], {
    cwd,
    stdio: 'pipe',
  });

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

let app: ElectronApplication;
let page: Page;
let ws: string;
let outside: string;
let consoleLines: string[] = [];

test.beforeEach(async () => {
  const base = mkdtempSync(join(tmpdir(), 'orbyte-e2e-ws-'));
  ws = join(base, 'fixture');
  outside = join(base, 'outside.txt');
  mkdirSync(join(ws, 'src'), { recursive: true });
  writeFileSync(join(ws, 'src', 'hello.ts'), 'export const greeting = "hello";\n');
  writeFileSync(join(ws, 'README.md'), '# Fixture\n');
  writeFileSync(outside, 'secret outside the workspace\n');
  git(ws, 'init', '-q', '-b', 'main');
  git(ws, 'add', '.');
  git(ws, 'commit', '-q', '-m', 'fixture');

  const env = { ...process.env, ORBYTE_USER_DATA_DIR: join(base, 'userdata'), ORBYTE_E2E_WORKSPACE: ws } as Record<string, string>;
  delete env['ELECTRON_RENDERER_URL'];
  delete env['ELECTRON_RUN_AS_NODE'];
  app = await electron.launch({ args: ['.'], env });
  page = await app.firstWindow();
  consoleLines = [];
  page.on('console', (m) => consoleLines.push(m.text()));
  await page.waitForSelector('.workbench');
});
test.afterEach(async () => {
  await app?.close();
});

test('opens the fixture, edits and saves a file, and shows its Git diff', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');
  await expect(page.locator('.explorer-root')).toContainText('main');

  await page.getByRole('treeitem', { name: /src/ }).getByRole('button').first().click();
  await page.getByRole('button', { name: 'hello.ts' }).click();
  await expect(page.locator('.editor-file')).toContainText('src/hello.ts');
  await expect(page.locator('.view-lines')).toContainText('greeting');
  // Monaco's worker runs under worker-src 'self' (no blob:) instead of silently falling back to the main thread.
  await expect.poll(() => page.workers().length).toBeGreaterThan(0);
  expect(consoleLines.filter((l) => /Content Security Policy|Could not create web worker/i.test(l))).toEqual([]);

  await page.locator('.editor-host .view-lines').click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type('export const added = 42;');
  await expect(page.getByLabel('Unsaved changes')).toBeVisible();
  await page.keyboard.press('Control+s');
  await expect(page.getByLabel('Unsaved changes')).toHaveCount(0);

  const onDisk = readFileSync(join(ws, 'src', 'hello.ts'), 'utf8');
  expect(onDisk).toContain('export const added = 42;');
  expect(onDisk.startsWith('export const greeting = "hello";\n')).toBe(true);

  await expect(page.getByRole('button', { name: 'hello.ts' }).locator('.git-badge')).toHaveText('M');
  await page.getByRole('button', { name: 'Show diff' }).click();
  const diff = page.getByTestId('git-diff');
  await expect(diff).toContainText('+export const added = 42;');
  await expect(diff).toContainText('src/hello.ts');
});

test('rejects paths outside the workspace through the bridge', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');
  const results = await page.evaluate(async (abs) => {
    const o = (window as unknown as { orbyte: OrbyteBridge }).orbyte.workspace;
    return [
      await o.read({ path: '../outside.txt' }),
      await o.read({ path: abs }),
      await o.write({ path: '../outside.txt', content: 'pwned', expectedHash: null }),
      await o.list({ path: '..' }),
    ].map((r) => r.ok);
  }, outside);
  expect(results).toEqual([false, false, false, false]);
  expect(readFileSync(outside, 'utf8')).toBe('secret outside the workspace\n');
});

test('runs a terminal, and kill leaves no shell process behind', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');
  await page.getByRole('button', { name: 'New terminal' }).click();
  const status = page.locator('.terminal-status');
  await expect(status).toContainText('Running');
  const pid = Number(await status.getAttribute('data-pid'));
  expect(pid).toBeGreaterThan(0);
  expect(alive(pid)).toBe(true);

  await page.locator('.terminal-host').click();
  await page.keyboard.type('echo orbyte-pty-ok');
  await page.keyboard.press('Enter');
  await expect(page.locator('.terminal-host .xterm-rows')).toContainText('orbyte-pty-ok', { timeout: 15_000 });

  await page.getByRole('button', { name: 'Kill terminal' }).click();
  await expect(status).toContainText('Exited', { timeout: 10_000 });
  await expect.poll(() => alive(pid), { timeout: 10_000 }).toBe(false);
  await expect(page.locator('.terminal-pane [role="alert"]')).toHaveCount(0);
});

test('closing the app kills a running terminal', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');
  await page.getByRole('button', { name: 'New terminal' }).click();
  const status = page.locator('.terminal-status');
  await expect(status).toContainText('Running');
  const pid = Number(await status.getAttribute('data-pid'));
  await app.close();
  await expect.poll(() => alive(pid), { timeout: 10_000 }).toBe(false);
});

test('Assistant Sign in opens the Terminal with a running shell (it types only the fixed command agy)', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('providers:list');
    ipcMain.handle('providers:list', () => ({
      ok: true,
      data: [{ id: '11111111-1111-4111-8111-111111111111', label: 'Antigravity CLI (signed in)', kind: 'agent-cli', target: '{"command":"agy","mode":"login","loginTermsAcknowledged":true}', secretRefId: null, billing: 'subscription', privacy: 'cloud', latencyMs: 'unknown', enabled: true, capabilities: {}, quotaNotice: null, createdAt: 1 }],
    }));
  });
  await page.reload();
  await page.waitForSelector('.workbench');
  await page.getByRole('button', { name: 'Go to Assistant' }).click();
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.locator('.terminal-status')).toContainText('Running', { timeout: 10_000 });
  await expect(page.locator('.terminal-host .xterm-rows')).toContainText('agy', { timeout: 15_000 });
});

test('Explorer New file creates and opens a file, and the Assistant is docked beside the editor', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');
  // The Assistant is a right-hand dock in the workspace view, not a separate full-screen page.
  const dock = await page.locator('.area-assistant').boundingBox();
  const editor = await page.locator('.area-editor').boundingBox();
  expect(dock && editor && dock.x >= editor.x + editor.width - 1).toBeTruthy();
  await expect(page.locator('.area-assistant .asst-main')).toBeVisible();

  await page.getByRole('button', { name: 'New file' }).click();
  await page.getByLabel('New file name').fill('src/created.ts');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('treeitem', { name: /created\.ts/ })).toBeVisible();
  expect(readFileSync(join(ws, 'src', 'created.ts'), 'utf8')).toBe('');
  // Never overwrites: creating the same name again is refused.
  await page.getByRole('button', { name: 'New file' }).click();
  await page.getByLabel('New file name').fill('README.md');
  await page.keyboard.press('Enter');
  await expect(page.locator('.explorer-new [role="alert"]')).toContainText('already exists');
  expect(readFileSync(join(ws, 'README.md'), 'utf8')).toBe('# Fixture\n');
});
