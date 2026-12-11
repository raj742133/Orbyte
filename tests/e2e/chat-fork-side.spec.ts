// "Fork from here" and "Ask in side chat" in the built app. Main's task IPC is replaced with an in-memory stub (as in
// claude-ui.spec.ts): a fake `claude` cannot be put on PATH here because runs spawn an absolute .exe with shell:false.
// The main-process side (slicing, seeding, --fork-session, compaction) is covered by tests/integration/chat-fork-compact.test.ts.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { makeTempDir } from '../fixtures/temp-dirs';

let app: ElectronApplication;
let page: Page;

test.beforeEach(async () => {
  const base = makeTempDir(join(tmpdir(), 'orbyte-e2e-fork-'));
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
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');
  await app.evaluate(({ ipcMain }) => {
    type Ev = { id: string; schemaVersion: number; taskId: string; agentId: string; timestamp: number; type: string; summary: string; redactedPayloadJson: string };
    type Task = { id: string; workspaceId: string; mode: string; status: string; title: string; createdAt: number; updatedAt: number };
    const g = globalThis as unknown as { __forks: unknown[]; __runs: unknown[]; __tasks: Task[]; __events: Record<string, Ev[]> };
    const MAIN = '11111111-1111-4111-8111-111111111111';
    const ev = (taskId: string, id: string, type: string, payload: object): Ev => ({ id, schemaVersion: 1, taskId, agentId: 'a', timestamp: 1, type, summary: type, redactedPayloadJson: JSON.stringify(payload) });
    g.__forks = [];
    g.__runs = [];
    g.__tasks = [{ id: MAIN, workspaceId: 'w1', mode: 'approval-first', status: 'completed', title: 'Plan the API', createdAt: 1, updatedAt: 2 }];
    g.__events = {
      [MAIN]: [
        ev(MAIN, 'e1', 'task.created', { prompt: 'Plan the API' }),
        ev(MAIN, 'e2', 'provider.run', { kind: 'claude-code', status: 'ok' }),
        ev(MAIN, 'e3', 'model.response', { message: 'Use REST with three endpoints.' }),
        ev(MAIN, 'e4', 'user.message', { prompt: 'Now the database' }),
        ev(MAIN, 'e5', 'model.response', { message: 'Use SQLite with two tables.' }),
      ],
    };
    let n = 0;
    ipcMain.removeHandler('providers:list');
    ipcMain.handle('providers:list', () => ({
      ok: true,
      data: [
        { id: '22222222-2222-4222-8222-222222222222', label: 'Claude Code', kind: 'claude-code', target: '{"command":"claude","loginTermsAcknowledged":true}', secretRefId: null, billing: 'subscription', privacy: 'cloud', latencyMs: 'unknown', enabled: true, capabilities: {}, quotaNotice: null, createdAt: 1 },
        { id: '33333333-3333-4333-8333-333333333333', label: 'Antigravity', kind: 'agent-cli', target: '{"command":"agy","mode":"login","loginTermsAcknowledged":true}', secretRefId: null, billing: 'quota', privacy: 'cloud', latencyMs: 'unknown', enabled: true, capabilities: {}, quotaNotice: null, createdAt: 1 },
      ],
    }));
    ipcMain.removeHandler('tasks:list');
    ipcMain.handle('tasks:list', () => ({ ok: true, data: g.__tasks }));
    ipcMain.removeHandler('tasks:export');
    ipcMain.handle('tasks:export', (_e, req: { taskId: string }) => ({ ok: true, data: { schemaVersion: 1, task: g.__tasks.find((t) => t.id === req.taskId), artifacts: [], events: g.__events[req.taskId] ?? [] } }));
    ipcMain.removeHandler('tasks:events');
    ipcMain.handle('tasks:events', (_e, req: { taskId: string }) => ({ ok: true, data: g.__events[req.taskId] ?? [] }));
    // Same cut rule as main's forkSlice: up to and including the chosen message.
    ipcMain.removeHandler('tasks:fork');
    ipcMain.handle('tasks:fork', (_e, req: { taskId: string; upToEventId?: string; side?: boolean; quote?: string }) => {
      g.__forks.push(req);
      const id = `44444444-4444-4444-8444-00000000000${++n}`;
      const src = g.__events[req.taskId] ?? [];
      const cut = req.upToEventId ? src.findIndex((e) => e.id === req.upToEventId) : src.length - 1;
      const copy = src.slice(0, cut + 1).map((e, i) => ({ ...e, id: `${id}-${i}`, taskId: id }));
      copy.push(ev(id, `${id}-f`, 'fork.created', { side: !!req.side }));
      if (req.side) copy.push(ev(id, `${id}-s`, 'chat.side', { quote: req.quote ?? '' }));
      g.__events[id] = copy;
      const parent = g.__tasks.find((t) => t.id === req.taskId)!;
      const task = { ...parent, id, title: `${req.side ? 'Side chat: ' : 'Fork of '}${parent.title}`, createdAt: Date.now(), updatedAt: Date.now() };
      g.__tasks = [task, ...g.__tasks];
      return { ok: true, data: task };
    });
    ipcMain.removeHandler('tasks:run');
    ipcMain.handle('tasks:run', (_e, req: { taskId?: string; prompt: string; providerId: string }) => {
      g.__runs.push(req);
      const id = req.taskId!;
      const list = g.__events[id]!;
      list.push(ev(id, `${id}-u${list.length}`, 'user.message', { prompt: req.prompt }), ev(id, `${id}-r${list.length}`, 'model.response', { message: `Side answer about: ${req.prompt}` }));
      return { ok: true, data: g.__tasks.find((t) => t.id === id) };
    });
  });
  await page.reload();
  await page.waitForSelector('.workbench');
  await expect(page.locator('.explorer-root')).toContainText('fixture');
  await page.getByRole('button', { name: 'Go to Assistant' }).click();
  await page.getByRole('button', { name: 'Chat history' }).click();
  await page.getByText('Plan the API').first().click();
  await expect(page.locator('.asst-chat')).toContainText('Use SQLite with two tables.');
});
test.afterEach(async () => {
  await app?.close();
});

const shots = process.env['ORBYTE_SHOTS_DIR'];

test('Fork from here on an earlier answer opens a fork with the conversation up to that answer', async () => {
  const first = page.locator('.msg-assistant').filter({ hasText: 'Use REST with three endpoints.' });
  await first.hover();
  await first.getByRole('button', { name: 'Fork from here' }).click();
  await expect.poll(() => app.evaluate(() => (globalThis as unknown as { __forks: unknown[] }).__forks)).toEqual([{ taskId: '11111111-1111-4111-8111-111111111111', upToEventId: 'e3' }]);
  await expect(page.locator('.asst-chat')).toContainText('Use REST with three endpoints.');
  await expect(page.locator('.asst-chat')).not.toContainText('Use SQLite with two tables.');
  await expect(page.getByTestId('chat-note')).toContainText('Forked');
  // The fork is nested under its parent in the history.
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('orbyte:chat-forks') ?? '{}'))).toEqual({ '44444444-4444-4444-8444-000000000001': '11111111-1111-4111-8111-111111111111' });
  if (shots) await page.locator('.asst').screenshot({ path: join(shots, 'e2e-fork.png') });
});

test('Ask in side chat: a drawer seeded with the quote, its own record, and Bring back drafts without sending', async () => {
  const answer = page.locator('.msg-assistant').filter({ hasText: 'Use SQLite with two tables.' });
  await answer.hover();
  await answer.getByRole('button', { name: 'Ask in side chat' }).click();
  const drawer = page.getByTestId('side-chat');
  await expect(drawer).toBeVisible();
  await expect(drawer.getByLabel('Asking about')).toContainText('Use SQLite with two tables.');
  const fork = await app.evaluate(() => (globalThis as unknown as { __forks: Array<Record<string, unknown>> }).__forks[0]);
  expect(fork).toMatchObject({ side: true, upToEventId: 'e5', quote: 'Use SQLite with two tables.' });
  await drawer.getByRole('textbox', { name: 'Side question' }).fill('Why SQLite?');
  await drawer.getByRole('textbox', { name: 'Side question' }).press('Enter');
  await expect(drawer).toContainText('Side answer about: Why SQLite?');
  const runs = await app.evaluate(() => (globalThis as unknown as { __runs: Array<{ taskId?: string; prompt: string }> }).__runs);
  expect(runs).toEqual([expect.objectContaining({ taskId: '44444444-4444-4444-8444-000000000001', prompt: 'Why SQLite?' })]);
  // The main thread did not change, and the side chat is hidden from the main list.
  await expect(page.locator('.asst-chat')).not.toContainText('Why SQLite?');
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('orbyte:side-chats') ?? '{}'))).toEqual({ '44444444-4444-4444-8444-000000000001': '11111111-1111-4111-8111-111111111111' });
  if (shots) await page.locator('.asst').screenshot({ path: join(shots, 'e2e-side-chat.png') });
  await drawer.getByRole('button', { name: 'Bring back to main chat' }).click();
  await expect(page.locator('#asst-prompt')).toHaveValue(/From a side chat \("Why SQLite\?"\):\n> Side answer about: Why SQLite\?/);
  // Drafted only: nothing else was sent.
  expect(await app.evaluate(() => (globalThis as unknown as { __runs: unknown[] }).__runs.length)).toBe(1);
  await drawer.getByRole('button', { name: 'Close side chat' }).click();
  await expect(drawer).toHaveCount(0);
});
