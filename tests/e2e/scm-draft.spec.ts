// AI commit message in Source control (R48). The draft channel is stubbed in the main process: no real CLI runs and nothing leaves the machine.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import { cleanupTempDirs, makeTempDir } from '../fixtures/temp-dirs';

let app: ElectronApplication;
let page: Page;
let ws: string;
let scm: Locator;

const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, stdio: 'pipe' }).toString().trim();

test.beforeEach(async () => {
  const base = makeTempDir(join(tmpdir(), 'orbyte-e2e-draft-'));
  ws = join(base, 'fixture');
  mkdirSync(join(ws, 'src'), { recursive: true });
  writeFileSync(join(ws, 'src', 'hello.ts'), 'export const hello = 1;\n');
  git(ws, 'init', '-q', '-b', 'main');
  git(ws, 'config', 'user.email', 'e2e@example.invalid');
  git(ws, 'config', 'user.name', 'e2e');
  git(ws, 'add', '-A');
  git(ws, 'commit', '-qm', 'initial');
  // An unstaged edit so there is something to describe.
  writeFileSync(join(ws, 'src', 'hello.ts'), 'export const hello = 2;\n');
  const env = { ...process.env, ORBYTE_USER_DATA_DIR: join(base, 'userdata'), ORBYTE_E2E_WORKSPACE: ws } as Record<string, string>;
  delete env['ELECTRON_RENDERER_URL'];
  delete env['ELECTRON_RUN_AS_NODE'];
  app = await electron.launch({ args: ['.'], env });
  page = await app.firstWindow();
  await page.waitForSelector('.workbench');
  scm = page.getByRole('region', { name: 'Source control' });
});
test.afterEach(async () => {
  await app?.close();
});

const PROVIDER = { id: '33333333-3333-4333-8333-333333333333', label: 'Claude Code', kind: 'claude-code', target: '{"command":"claude","loginTermsAcknowledged":true}', secretRefId: null, billing: 'subscription', privacy: 'cloud', latencyMs: 'unknown', enabled: true, capabilities: {}, quotaNotice: null, createdAt: 1 };

async function stubProviders(list: unknown[]) {
  await app.evaluate(({ ipcMain }, data) => {
    ipcMain.removeHandler('providers:list');
    ipcMain.handle('providers:list', () => ({ ok: true, data }));
  }, list);
}
async function open() {
  await page.reload();
  await page.waitForSelector('.workbench');
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');
  await page.getByRole('button', { name: 'More views' }).click(); // Source Control is under More
  await page.getByRole('menuitem', { name: 'Go to Source Control' }).click();
  await expect(scm.getByRole('list', { name: 'Changes' })).toContainText('hello.ts');
}

test('a draft fills the editable commit box, shows the one-time notice, and never commits', async () => {
  await stubProviders([PROVIDER]);
  await app.evaluate(({ ipcMain }) => {
    const g = globalThis as unknown as { __draftCalls: unknown[] };
    g.__draftCalls = [];
    ipcMain.removeHandler('scm:draftCommit');
    ipcMain.handle('scm:draftCommit', (_e, req) => {
      g.__draftCalls.push(req);
      return { ok: true, data: { cancelled: false, message: 'Bump hello constant\n\nChange hello from 1 to 2.', source: 'unstaged', files: 1, excluded: [{ path: '.env', reason: 'secret' }], truncated: true, providerLabel: 'Claude Code' } };
    });
  });
  await open();
  const before = git(ws, 'rev-list', '--count', 'HEAD');
  const button = scm.getByRole('button', { name: 'Draft message with AI' });
  await expect(button).toBeEnabled();
  // The first-time notice says where the diff goes, before anything is sent.
  await expect(scm.getByRole('note')).toContainText('Claude Code');
  await expect(scm.getByRole('note')).toContainText('Secret-looking and binary files are left out');
  expect(await app.evaluate(() => (globalThis as unknown as { __draftCalls: unknown[] }).__draftCalls.length)).toBe(0);

  await button.click();
  const box = scm.getByLabel('Commit message');
  await expect(box).toHaveValue('Bump hello constant\n\nChange hello from 1 to 2.');
  await expect(scm.getByRole('status').filter({ hasText: 'Draft from unstaged' })).toContainText('Not sent: .env (secret)');
  await expect(scm.getByRole('status').filter({ hasText: 'Draft from unstaged' })).toContainText('cut to fit the size limit');
  // The notice is one-time.
  await expect(scm.getByRole('note')).toHaveCount(0);

  // The click carried the explicit confirmation and the chosen provider, and nothing else.
  const calls = await app.evaluate(() => (globalThis as unknown as { __draftCalls: Array<Record<string, unknown>> }).__draftCalls);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ providerId: PROVIDER.id, confirm: true });

  // It is only text in the box: editable, and no commit happened.
  await box.fill('my own wording');
  await expect(box).toHaveValue('my own wording');
  expect(git(ws, 'rev-list', '--count', 'HEAD')).toBe(before);
  expect(git(ws, 'status', '--porcelain')).toContain('src/hello.ts');
});

test('without an enabled CLI provider the button is disabled and says why', async () => {
  await stubProviders([]);
  await open();
  await expect(scm.getByRole('button', { name: 'Draft message with AI' })).toBeDisabled();
  await expect(scm.getByText(/Add or enable a Claude Code or Antigravity CLI provider/)).toBeVisible();
});

test('Cancel stops a running draft and leaves the commit box alone', async () => {
  await stubProviders([PROVIDER]);
  await app.evaluate(({ ipcMain }) => {
    let release: (v: unknown) => void = () => {};
    ipcMain.removeHandler('scm:draftCommit');
    ipcMain.handle('scm:draftCommit', () => new Promise((resolve) => (release = resolve)));
    ipcMain.removeHandler('scm:draftCancel');
    ipcMain.handle('scm:draftCancel', () => {
      release({ ok: true, data: { cancelled: true } });
      return { ok: true, data: { cancelled: true } };
    });
  });
  await open();
  const box = scm.getByLabel('Commit message');
  await box.fill('keep me');
  await scm.getByRole('button', { name: 'Draft message with AI' }).click();
  await expect(scm.getByRole('button', { name: 'Drafting…' })).toBeDisabled();
  await scm.getByRole('button', { name: 'Cancel' }).click();
  await expect(scm.getByRole('status')).toHaveText('Cancelled.');
  await expect(box).toHaveValue('keep me');
  await expect(scm.getByRole('button', { name: 'Draft message with AI' })).toBeEnabled();
});

test('a provider failure is shown as text and does not touch the commit box', async () => {
  await stubProviders([PROVIDER]);
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('scm:draftCommit');
    ipcMain.handle('scm:draftCommit', () => ({ ok: false, code: 'PROVIDER_FAILED', message: 'Claude Code timed out after 120s.' }));
  });
  await open();
  const box = scm.getByLabel('Commit message');
  await box.fill('keep me');
  await scm.getByRole('button', { name: 'Draft message with AI' }).click();
  await expect(scm.getByRole('status')).toHaveText('Claude Code timed out after 120s.');
  await expect(box).toHaveValue('keep me');
});

// Remove this file's temp dirs (workspace, user data) after the app has closed.
test.afterAll(() => cleanupTempDirs());
