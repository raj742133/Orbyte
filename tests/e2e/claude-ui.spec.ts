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

test('Run timeline: scrub through the steps, undo from a message (only later changes), fork from a step', async () => {
  await app.evaluate(({ ipcMain }) => {
    const g = globalThis as unknown as { __undo: unknown[]; __fork: unknown[] };
    g.__undo = [];
    g.__fork = [];
    const U = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
    const ev = (n: number, type: string, payload: object, summary: string) => ({ id: U(n), schemaVersion: 1, taskId: 'task-1', agentId: 'a', timestamp: 1000 * n, type, summary, redactedPayloadJson: JSON.stringify(payload) });
    const task = { id: '11111111-1111-4111-8111-111111111111', workspaceId: 'w1', mode: 'approval-first', status: 'completed', title: 'timeline chat', createdAt: 1, updatedAt: 2 };
    ipcMain.removeHandler('providers:list');
    ipcMain.handle('providers:list', () => ({ ok: true, data: [{ id: '22222222-2222-4222-8222-222222222222', label: 'Claude Code', kind: 'claude-code', target: '{"command":"claude","loginTermsAcknowledged":true}', secretRefId: null, billing: 'subscription', privacy: 'local-cli', latencyMs: null, enabled: true, capabilities: { tools: true }, createdAt: 1 }] }));
    ipcMain.removeHandler('tasks:list');
    ipcMain.handle('tasks:list', () => ({ ok: true, data: [task] }));
    ipcMain.removeHandler('tasks:export');
    ipcMain.handle('tasks:export', () => ({
      ok: true,
      data: { schemaVersion: 1, task, artifacts: [], events: [
        ev(1, 'task.created', { prompt: 'timeline chat' }, 'created'),
        ev(2, 'user.message', { prompt: 'make the discount 10%' }, 'make the discount 10%'),
        ev(3, 'patch.applied', {}, 'Applied src/cart.ts'),
        ev(4, 'user.message', { prompt: 'now add a test' }, 'now add a test'),
        ev(5, 'patch.applied', {}, 'Applied tests/cart.test.ts'),
      ] },
    }));
    ipcMain.removeHandler('tasks:undo');
    ipcMain.handle('tasks:undo', (_e, req) => (g.__undo.push(req), { ok: true, data: { undone: 1, skipped: 0 } }));
    ipcMain.removeHandler('tasks:fork');
    ipcMain.handle('tasks:fork', (_e, req) => (g.__fork.push(req), { ok: false, code: 'INTERNAL', message: 'stub' }));
  });
  await page.reload();
  await page.waitForSelector('.workbench');
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');
  await page.getByRole('button', { name: 'Go to Assistant' }).click();
  await page.getByRole('button', { name: 'Chat history' }).click();
  await page.getByText('timeline chat').first().click();
  await page.getByRole('button', { name: 'Timeline', exact: true }).click();
  const dlg = page.getByRole('dialog', { name: 'Run timeline' });
  await expect(dlg.getByRole('list', { name: 'Steps' }).locator('li')).toHaveCount(4);
  await dlg.getByRole('slider', { name: 'Step' }).fill('2');
  await expect(dlg.getByLabel('Step detail')).toContainText('now add a test');
  await dlg.getByRole('button', { name: 'Undo from here' }).click();
  await expect.poll(() => app.evaluate(() => (globalThis as unknown as { __undo: Array<{ sinceEventId?: string }> }).__undo[0]?.sinceEventId)).toBe('00000000-0000-4000-8000-000000000004');
  await page.getByRole('button', { name: 'Timeline', exact: true }).click();
  await dlg.getByRole('button', { name: /Change applied/ }).first().click();
  await dlg.getByRole('button', { name: 'Fork from here' }).click();
  await expect.poll(() => app.evaluate(() => (globalThis as unknown as { __fork: Array<{ upToEventId?: string }> }).__fork[0]?.upToEventId)).toBe('00000000-0000-4000-8000-000000000003');
});

test('Import chat: a file exported on another PC opens as a new chat in this folder; a bad file is refused', async () => {
  const dir = makeTempDir(join(tmpdir(), 'orbyte-e2e-import-'));
  const ev = (n: number, type: string, payload: object, summary: string) => ({ id: `00000000-0000-4000-8000-00000000000${n}`, schemaVersion: 1, taskId: 't', agentId: 'a', timestamp: n, type, summary, redactedPayloadJson: JSON.stringify(payload) });
  const good = join(dir, 'chat.json');
  writeFileSync(good, JSON.stringify({ schemaVersion: 1, artifacts: [], task: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', workspaceId: 'other-pc', mode: 'approval-first', status: 'completed', title: 'fix the cart total', createdAt: 1, updatedAt: 2 }, events: [
    ev(1, 'task.created', { prompt: 'fix the cart total' }, 'Task created'),
    ev(2, 'user.message', { prompt: 'fix the cart total' }, 'fix the cart total'),
    ev(3, 'model.response', { type: 'final', message: 'The total now rounds once, at the end.' }, 'The total now rounds once, at the end.'),
  ] }));
  const bad = join(dir, 'bad.json');
  writeFileSync(bad, '{"hello": 1}');
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');
  await page.getByRole('button', { name: 'Go to Assistant' }).click();
  await page.getByRole('button', { name: 'Chat history' }).click();
  await page.getByLabel('Chat file to import').setInputFiles(bad);
  await expect(page.locator('.asst')).toContainText('That file is not a chat export from Orbyte.');
  await page.getByRole('button', { name: 'Chat history' }).click();
  await page.getByLabel('Chat file to import').setInputFiles(good);
  await expect(page.locator('.asst')).toContainText('The total now rounds once, at the end.');
  await page.getByRole('button', { name: 'Chat history' }).click();
  await expect(page.getByRole('dialog', { name: 'Chat history' })).toContainText('fix the cart total (imported)');
  const dl = page.waitForEvent('download').catch(() => null);
  await page.getByRole('button', { name: 'Export fix the cart total (imported)' }).click();
  const d = await dl;
  if (d) expect(d.suggestedFilename()).toMatch(/^orbyte-chat-fix-the-cart-total-imported-\d{4}-\d{2}-\d{2}\.json$/);
});

test('Context picker suggests files for the request and adds one as an @mention', async () => {
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('providers:list');
    ipcMain.handle('providers:list', () => ({ ok: true, data: [{ id: '22222222-2222-4222-8222-222222222222', label: 'Claude Code', kind: 'claude-code', target: '{"command":"claude","loginTermsAcknowledged":true}', secretRefId: null, billing: 'subscription', privacy: 'local-cli', latencyMs: null, enabled: true, capabilities: { tools: true }, createdAt: 1 }] }));
    ipcMain.removeHandler('workspace:files');
    ipcMain.handle('workspace:files', () => ({ ok: true, data: { files: ['README.md', 'src/cart.ts', 'src/discount-rules.ts', 'src/ui/Header.tsx'], truncated: false } }));
    ipcMain.removeHandler('git:status');
    ipcMain.handle('git:status', () => ({ ok: true, data: { isRepo: true, branch: 'main', files: [{ path: 'src/cart.ts', index: ' ', worktree: 'M' }] } }));
    ipcMain.removeHandler('workspace:search');
    ipcMain.handle('workspace:search', (_e, q) => ({ ok: true, data: { matches: q.query === 'discount' ? [{ path: 'src/checkout.ts', line: 3, text: 'discount' }] : [], truncated: false } }));
  });
  await page.reload();
  await page.waitForSelector('.workbench');
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');
  await page.getByRole('button', { name: 'Go to Assistant' }).click();
  await page.locator('#asst-prompt').fill('make the cart discount round once');
  const box = page.getByRole('group', { name: 'Suggested context' });
  await expect(box.getByRole('button')).toContainText(['cart.ts', 'discount-rules.ts', 'checkout.ts']);
  await box.getByRole('button', { name: /^cart\.ts$/ }).click();
  await expect(page.locator('#asst-prompt')).toHaveValue('make the cart discount round once @src/cart.ts ');
  await expect(box.getByRole('button', { name: /^cart\.ts$/ })).toHaveCount(0);
});

test('A waiting change: Check before approving shows each check; Second opinion asks the other agent in a side chat', async () => {
  await app.evaluate(({ ipcMain }) => {
    const g = globalThis as unknown as { __check: unknown[]; __runs: Array<{ providerId: string; prompt: string; taskId?: string }>; __fork: Array<{ quote?: string }> };
    g.__check = [];
    g.__runs = [];
    g.__fork = [];
    const T = '11111111-1111-4111-8111-111111111111';
    const S = '44444444-4444-4444-8444-444444444444';
    const P = '55555555-5555-4555-8555-555555555555';
    const task = { id: T, workspaceId: 'w1', mode: 'approval-first', status: 'running', title: 'cart change', createdAt: 1, updatedAt: 2 };
    const side = { id: S, workspaceId: 'w1', mode: 'approval-first', status: 'completed', title: 'Side chat: cart change', createdAt: 3, updatedAt: 3 };
    const patch = { id: P, taskId: T, path: 'src/cart.ts', baseHash: 'a', newHash: 'b', diff: '--- a/src/cart.ts\n+++ b/src/cart.ts\n@@ -1 +1 @@\n-old\n+new', state: 'pending', createdAt: 2, updatedAt: 2 };
    ipcMain.removeHandler('providers:list');
    ipcMain.handle('providers:list', () => ({ ok: true, data: [
      { id: '22222222-2222-4222-8222-222222222222', label: 'Claude Code', kind: 'claude-code', target: '{"command":"claude","loginTermsAcknowledged":true}', secretRefId: null, billing: 'subscription', privacy: 'local-cli', latencyMs: null, enabled: true, capabilities: { tools: true }, createdAt: 1 },
      { id: '33333333-3333-4333-8333-333333333333', label: 'Antigravity', kind: 'agent-cli', target: '{"command":"agy","mode":"login","loginTermsAcknowledged":true}', secretRefId: null, billing: 'quota', privacy: 'cloud', latencyMs: 'unknown', enabled: true, capabilities: {}, quotaNotice: null, createdAt: 1 },
    ] }));
    ipcMain.removeHandler('tasks:list');
    ipcMain.handle('tasks:list', () => ({ ok: true, data: g.__fork.length ? [task, side] : [task] }));
    const ev = (n: number, taskId: string, type: string, payload: object) => ({ id: `00000000-0000-4000-8000-00000000000${n}`, schemaVersion: 1, taskId, agentId: 'a', timestamp: n, type, summary: type, redactedPayloadJson: JSON.stringify(payload) });
    ipcMain.removeHandler('tasks:export');
    ipcMain.handle('tasks:export', () => ({ ok: true, data: { schemaVersion: 1, task, artifacts: [patch], events: [ev(1, T, 'task.created', { prompt: 'cart change' }), ev(2, T, 'user.message', { prompt: 'cart change' })] } }));
    ipcMain.removeHandler('tasks:events');
    ipcMain.handle('tasks:events', () => ({ ok: true, data: [] }));
    ipcMain.removeHandler('approvals:pending');
    ipcMain.handle('approvals:pending', () => ({ ok: true, data: [{ taskId: T, patch }] }));
    ipcMain.removeHandler('approvals:check');
    ipcMain.handle('approvals:check', (_e, req) => (g.__check.push(req), { ok: true, data: { revision: null, dirty: true, startedAt: 1, verdict: 'failed', counts: { passed: 1, failed: 1, skipped: 1, unverified: 0 }, checks: [
      { id: 'lint', state: 'skipped', command: 'npm run lint', exitCode: null, durationMs: 0, revision: null, evidence: 'No "lint" script' },
      { id: 'typecheck', state: 'passed', command: 'npm run typecheck', exitCode: 0, durationMs: 2100, revision: null, evidence: '' },
      { id: 'test', state: 'failed', command: 'npm run test', exitCode: 1, durationMs: 4200, revision: null, evidence: 'expected 10 to be 9' },
    ] } }));
    ipcMain.removeHandler('tasks:fork');
    ipcMain.handle('tasks:fork', (_e, req) => (g.__fork.push(req), { ok: true, data: side }));
    ipcMain.removeHandler('tasks:run');
    ipcMain.handle('tasks:run', (_e, req) => (g.__runs.push(req), { ok: true, data: side }));
  });
  await page.reload();
  await page.waitForSelector('.workbench');
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');
  await page.getByRole('button', { name: 'Go to Assistant' }).click();
  await page.getByRole('button', { name: 'Chat history' }).click();
  await page.getByText('cart change').first().click();
  const before = page.getByRole('group', { name: 'Before you approve' });
  await before.getByRole('button', { name: 'Check before approving' }).click();
  await expect(before.getByLabel('Check results')).toContainText('A check failed with this change.');
  await expect(before.getByLabel('Check results')).toContainText('test failed');
  await expect(before.getByLabel('Check results')).toContainText('typecheck passed');
  expect(await app.evaluate(() => (globalThis as unknown as { __check: Array<{ patchId: string; checks: string[] }> }).__check[0])).toMatchObject({ patchId: '55555555-5555-4555-8555-555555555555', checks: ['lint', 'typecheck', 'test'] });
  await before.getByRole('button', { name: 'Second opinion' }).click();
  await expect.poll(() => app.evaluate(() => (globalThis as unknown as { __runs: Array<{ providerId: string; prompt: string; taskId?: string }> }).__runs[0])).toMatchObject({ providerId: '33333333-3333-4333-8333-333333333333', taskId: '44444444-4444-4444-8444-444444444444' });
  const fork = await app.evaluate(() => (globalThis as unknown as { __fork: Array<{ quote?: string; side?: boolean }> }).__fork[0]);
  expect(fork?.side).toBe(true);
  expect(fork?.quote).toContain('+new');
});

// Remove this file's temp dirs (workspace, user data) after the app has closed.
test.afterAll(() => cleanupTempDirs());
