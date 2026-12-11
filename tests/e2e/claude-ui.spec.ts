// Claude Code provider in the Assistant: usage line and the signed-out path (stubbed provider; no real CLI is run).
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { cleanupTempDirs, makeTempDir } from '../fixtures/temp-dirs';

let app: ElectronApplication;
let page: Page;

test.beforeEach(async () => {
  const base = makeTempDir(join(tmpdir(), 'orbyte-e2e-cc-'));
  const ws = join(base, 'fixture');
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, 'README.md'), '# Fixture\n');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: ws });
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

test('Claude provider shows its usage line after a run, and offers claude auth login when signed out', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('providers:list');
    ipcMain.handle('providers:list', () => ({
      ok: true,
      data: [{ id: '22222222-2222-4222-8222-222222222222', label: 'Claude Code', kind: 'claude-code', target: '{"command":"claude","loginTermsAcknowledged":true}', secretRefId: null, billing: 'subscription', privacy: 'cloud', latencyMs: 'unknown', enabled: true, capabilities: {}, quotaNotice: null, createdAt: 1 }],
    }));
    ipcMain.removeHandler('tasks:list');
    ipcMain.handle('tasks:list', () => ({ ok: true, data: [{ id: 'task-failed-1', workspaceId: 'w1', mode: 'approval-first', status: 'failed', createdAt: 1, updatedAt: 2 }] }));
  });
  await page.reload();
  await page.waitForSelector('.workbench');
  await page.getByRole('button', { name: 'Go to Assistant' }).click();
  // Signed-out evidence (last task failed): Sign in is offered and runs the Claude sign-in command.
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
  // Usage reported by a run appears under the composer.
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]!.webContents.send('tasks:usage', {
      cli: 'claude',
      at: Date.now(),
      contextTokens: 52000,
      contextWindow: 1000000,
      fiveHour: { used: 0.25, resetsAt: Math.floor(Date.now() / 1000) + 3600 },
      sevenDay: { used: 0.39 },
    });
  });
  const line = page.locator('.asst').getByText(/5h 25%/);
  await expect(line).toBeVisible();
  await expect(page.locator('.asst')).toContainText('Week 39%');
  await expect(page.locator('.asst')).toContainText(/Context.*52/);
  await page.locator('.asst').screenshot({ path: join(tmpdir(), 'orbyte-usage-line.png') });
});

test('a follow-up typed in an open chat continues that chat; New chat starts a separate one', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');
  await app.evaluate(({ ipcMain }) => {
    const g = globalThis as unknown as { __runs: unknown[] };
    g.__runs = [];
    const ev = (id: string, type: string, payload: object) => ({ id, schemaVersion: 1, taskId: 'task-1', agentId: 'a', timestamp: 1, type, summary: type, redactedPayloadJson: JSON.stringify(payload) });
    const task = { id: 'task-1', workspaceId: 'w1', mode: 'approval-first', status: 'completed', title: 'first question', createdAt: 1, updatedAt: 2 };
    ipcMain.removeHandler('providers:list');
    ipcMain.handle('providers:list', () => ({ ok: true, data: [{ id: '22222222-2222-4222-8222-222222222222', label: 'Claude Code', kind: 'claude-code', target: '{"command":"claude","loginTermsAcknowledged":true}', secretRefId: null, billing: 'subscription', privacy: 'cloud', latencyMs: 'unknown', enabled: true, capabilities: {}, quotaNotice: null, createdAt: 1 }] }));
    ipcMain.removeHandler('tasks:list');
    ipcMain.handle('tasks:list', () => ({ ok: true, data: [task] }));
    ipcMain.removeHandler('tasks:export');
    ipcMain.handle('tasks:export', () => ({ ok: true, data: { schemaVersion: 1, task, artifacts: [], events: [ev('e1', 'task.created', { prompt: 'first question' }), ev('e2', 'model.response', { type: 'final', message: 'first answer', ops: [] })] } }));
    ipcMain.removeHandler('tasks:run');
    ipcMain.handle('tasks:run', (_e, req) => {
      g.__runs.push(req);
      return { ok: true, data: task };
    });
  });
  await page.reload();
  await page.waitForSelector('.workbench');
  // The folder main still has open comes back by itself after a reload (restart restore).
  await expect(page.locator('.explorer-root')).toContainText('fixture');
  await page.getByRole('button', { name: 'Go to Assistant' }).click();
  await page.getByRole('button', { name: 'Chat history' }).click();
  await page.getByText('first question').first().click();
  await expect(page.locator('.asst-chat')).toContainText('first answer');
  await page.locator('#asst-prompt').fill('follow up');
  await page.locator('#asst-prompt').press('Enter');
  await expect.poll(() => app.evaluate(() => (globalThis as unknown as { __runs: Array<{ taskId?: string; prompt: string }> }).__runs.map((r) => [r.taskId ?? null, r.prompt]))).toEqual([['task-1', 'follow up']]);
  await page.getByRole('button', { name: 'New Chat', exact: true }).click();
  await page.locator('#asst-prompt').fill('brand new');
  await page.locator('#asst-prompt').press('Enter');
  await expect.poll(() => app.evaluate(() => (globalThis as unknown as { __runs: Array<{ taskId?: string }> }).__runs.length)).toBe(2);
  expect(await app.evaluate(() => (globalThis as unknown as { __runs: Array<{ taskId?: string }> }).__runs[1]!.taskId ?? null)).toBeNull();
});

test('Autonomous mode is opt-in per run and an applied chat offers Undo this run', async () => {
  await app.evaluate(({ ipcMain }) => {
    const g = globalThis as unknown as { __runs: unknown[]; __undo: number };
    g.__runs = [];
    g.__undo = 0;
    const ev = (id: string, type: string, payload: object) => ({ id, schemaVersion: 1, taskId: 'task-1', agentId: 'a', timestamp: 1, type, summary: type, redactedPayloadJson: JSON.stringify(payload) });
    const task = { id: 'task-1', workspaceId: 'w1', mode: 'autonomous', status: 'completed', title: 'first question', createdAt: 1, updatedAt: 2 };
    ipcMain.removeHandler('providers:list');
    ipcMain.handle('providers:list', () => ({ ok: true, data: [{ id: '22222222-2222-4222-8222-222222222222', label: 'Claude Code', kind: 'claude-code', target: '{"command":"claude","loginTermsAcknowledged":true}', secretRefId: null, billing: 'subscription', privacy: 'cloud', latencyMs: 'unknown', enabled: true, capabilities: {}, quotaNotice: null, createdAt: 1 }] }));
    ipcMain.removeHandler('tasks:list');
    ipcMain.handle('tasks:list', () => ({ ok: true, data: [task] }));
    ipcMain.removeHandler('tasks:export');
    ipcMain.handle('tasks:export', () => ({ ok: true, data: { schemaVersion: 1, task, artifacts: [], events: [ev('e1', 'task.created', { prompt: 'first question' }), ev('e2', 'patch.applied', {})] } }));
    ipcMain.removeHandler('tasks:run');
    ipcMain.handle('tasks:run', (_e, req) => {
      g.__runs.push(req);
      return { ok: true, data: task };
    });
    ipcMain.removeHandler('tasks:undo');
    ipcMain.handle('tasks:undo', () => {
      g.__undo++;
      return { ok: true, data: { undone: 1, skipped: 1 } };
    });
  });
  await page.reload();
  await page.waitForSelector('.workbench');
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');
  await page.getByRole('button', { name: 'Go to Assistant' }).click();
  await page.getByRole('button', { name: 'Chat history' }).click();
  await page.getByText('first question').first().click();
  await page.getByRole('button', { name: /Options/ }).click();
  await expect(page.getByLabel('Mode', { exact: true })).toHaveValue('ask');
  await page.getByLabel('Mode', { exact: true }).selectOption('auto');
  await page.locator('#asst-prompt').fill('edit things');
  await page.locator('#asst-prompt').press('Enter');
  await expect.poll(() => app.evaluate(() => (globalThis as unknown as { __runs: Array<{ autonomous?: boolean }> }).__runs[0]?.autonomous)).toBe(true);
  await page.getByRole('button', { name: 'Undo this run' }).click();
  await expect(page.locator('.asst')).toContainText('Undone 1 change, left 1 you edited since');
  expect(await app.evaluate(() => (globalThis as unknown as { __undo: number }).__undo)).toBe(1);
});

// Remove this file's temp dirs (workspace, user data) after the app has closed.
test.afterAll(() => cleanupTempDirs());
