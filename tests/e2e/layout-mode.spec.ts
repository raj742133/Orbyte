// Chat layout toggle in the built app: IDE <-> Chat, side tabs, Full width, persistence across a restart, and the native Browser
// view sitting beside the Assistant (local http server only; no real site is contacted).
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';

let app: ElectronApplication;
let page: Page;
let server: Server;
let origin = '';
let base = '';
let ws = '';

const launch = async () => {
  const env = { ...process.env, ORBYTE_USER_DATA_DIR: join(base, 'userdata'), ORBYTE_E2E_WORKSPACE: ws } as Record<string, string>;
  delete env['ELECTRON_RENDERER_URL'];
  delete env['ELECTRON_RUN_AS_NODE'];
  app = await electron.launch({ args: ['.'], env });
  page = await app.firstWindow();
  await page.waitForSelector('.workbench');
};

test.beforeEach(async () => {
  server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<title>Layout Test</title><h1>docked browser</h1>');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  base = mkdtempSync(join(tmpdir(), 'orbyte-e2e-layout-'));
  ws = join(base, 'fixture');
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, 'readme.txt'), 'hello');
  await launch();
});
test.afterEach(async () => {
  await app?.close();
  await new Promise((r) => server.close(r));
});

const rect = (sel: string) => page.locator(sel).first().evaluate((e) => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; });

test('layout toggle docks a side pane beside the Assistant, and the choice survives a restart', async () => {
  const wb = page.locator('.workbench');
  await expect(wb).toHaveAttribute('data-layout', 'ide');
  await page.getByRole('button', { name: 'Open folder' }).click();

  await page.getByRole('button', { name: 'Chat', exact: true }).click();
  await expect(wb).toHaveAttribute('data-layout', 'chat');
  await expect(wb).toHaveAttribute('data-view', 'chat');
  await expect(page.locator('.area-assistant')).toBeVisible();
  await expect(page.locator('.area-editor')).toBeHidden();
  await expect(page.locator('.area-terminal')).toBeHidden();

  // Assistant on the left, side pane on the right, both with real size.
  const a = await rect('.area-assistant');
  const s = await rect('.area-draw');
  expect(a.w).toBeGreaterThan(300);
  expect(s.w).toBeGreaterThan(300);
  expect(s.x).toBeGreaterThan(a.x + a.w - 2);

  // Only the chosen side pane shows.
  await page.locator('.side-tab', { hasText: 'Notes' }).click();
  await expect(wb).toHaveAttribute('data-side', 'notes');
  await expect(page.locator('.area-notes')).toBeVisible();
  await expect(page.locator('.area-draw')).toBeHidden();

  // Full width hides the Assistant and gives the pane the room.
  await page.getByRole('button', { name: 'Full width' }).click();
  await expect(page.locator('.area-assistant')).toBeHidden();
  expect((await rect('.area-notes')).w).toBeGreaterThan(s.w);
  await page.getByRole('button', { name: 'Split view' }).click();
  await expect(page.locator('.area-assistant')).toBeVisible();

  // Like the reference design: no icon rail in this layout, the tabs are at the top right, and the pane has a close button.
  await expect(page.locator('.rail')).toHaveCount(0);
  const tab = (await rect('.side-tablist [role=tab]')).y;
  expect(tab).toBeLessThan(60);
  const before = await rect('.area-assistant');
  await page.getByRole('button', { name: 'Close side pane' }).click();
  await expect(wb).toHaveAttribute('data-sideclosed', '');
  await expect(page.locator('.area-notes')).toBeHidden();
  expect((await rect('.area-assistant')).w).toBeGreaterThan(before.w + 300);
  await page.locator('.side-tab', { hasText: 'Notes' }).click(); // reopens
  await expect(page.locator('.area-notes')).toBeVisible();
  await page.locator('.side-tab', { hasText: 'Notes' }).click(); // the open tab closes it again
  await expect(page.locator('.area-notes')).toBeHidden();
  await page.locator('.side-tab', { hasText: 'Notes' }).click();
  await expect(page.locator('.area-notes')).toBeVisible();

  // Persists across a restart.
  await app.close();
  await launch();
  await expect(page.locator('.workbench')).toHaveAttribute('data-layout', 'chat');
  await expect(page.locator('.workbench')).toHaveAttribute('data-side', 'notes');
  await page.getByRole('button', { name: 'IDE', exact: true }).click();
  await expect(page.locator('.workbench')).toHaveAttribute('data-layout', 'ide');
  await expect(page.locator('.area-editor')).toBeVisible();
});

test('native Browser view is sized and shown beside the Assistant, and hides when switching to Notes or back to IDE', async () => {
  const views = () =>
    app.evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows()[0]!;
      return (w.contentView.children as unknown as Array<{ getVisible(): boolean; getBounds(): { x: number; width: number; height: number }; webContents: { getURL(): string } }>)
        .filter((c) => c.webContents.getURL().startsWith('http'))
        .map((c) => ({ visible: c.getVisible(), x: c.getBounds().x, width: c.getBounds().width, height: c.getBounds().height }));
    });
  await page.getByRole('button', { name: 'Open folder' }).click();
  await page.getByRole('button', { name: 'Chat', exact: true }).click();
  await page.getByRole('tab', { name: 'Browser' }).click();
  const address = page.getByLabel('Browser address or search');
  await address.fill(origin.replace('http://', ''));
  await address.press('Enter');
  await expect.poll(async () => (await views())[0]?.visible, { timeout: 15_000 }).toBe(true);
  const [v] = await views();
  const a = await rect('.area-assistant');
  expect(v!.width).toBeGreaterThan(200);
  expect(v!.height).toBeGreaterThan(150);
  expect(v!.x).toBeGreaterThan(a.x + a.w - 4); // beside the Assistant, not over it

  await page.locator('.side-tab', { hasText: 'Notes' }).click();
  await expect.poll(async () => (await views())[0]?.visible).toBe(false);
  await page.getByRole('tab', { name: 'Browser' }).click();
  await expect.poll(async () => (await views())[0]?.visible, { timeout: 10_000 }).toBe(true);
  await page.getByRole('button', { name: 'Close side pane' }).click();
  await expect.poll(async () => (await views())[0]?.visible).toBe(false);
  await page.getByRole('tab', { name: 'Browser' }).click();
  await expect.poll(async () => (await views())[0]?.visible, { timeout: 10_000 }).toBe(true);
  await page.getByRole('button', { name: 'IDE', exact: true }).click();
  await expect.poll(async () => (await views())[0]?.visible).toBe(false);
});

test('chat sidebar is a per-folder tree: the open folder is a group with only its own chats and a + for a new one', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  await page.getByRole('button', { name: 'Chat', exact: true }).click();
  const group = page.getByRole('region', { name: 'fixture chats' });
  await expect(group).toBeVisible();
  await expect(group.locator('.proj-name')).toHaveText('fixture');
  await expect(group.getByText('No chats yet')).toBeVisible();
  // No global history list in this layout.
  await expect(page.locator('.hist-flat')).toBeHidden();
  await expect(group.getByRole('button', { name: 'New chat in fixture' })).toBeVisible();

  // A chat returned for this folder shows under its group (the main process filters tasks:list to the folder).
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('tasks:list');
    ipcMain.handle('tasks:list', () => ({ ok: true, data: [{ id: 'chat-1', workspaceId: 'w1', mode: 'approval-first', status: 'completed', title: 'Fix the login bug', createdAt: 1, updatedAt: 2 }] }));
  });
  await expect(group.getByRole('button', { name: 'Fix the login bug', exact: true })).toBeVisible({ timeout: 10_000 });
  await group.getByRole('button', { name: 'Fix the login bug', exact: true }).click();
  await expect(group.locator('.history-row[aria-current=true]')).toHaveCount(1);
  // "+" returns to a fresh chat.
  await group.getByRole('button', { name: 'New chat in fixture' }).click();
  await expect(group.locator('.history-row[aria-current=true]')).toHaveCount(0);
});

test('Chat layout: Skills tab, usage meters, and a single add-project spot (the sidebar; the bottom strip is IDE only)', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.project-tabs')).toBeVisible();
  await page.getByRole('button', { name: 'Chat', exact: true }).click();
  await expect(page.locator('.project-tabs')).toBeHidden();
  await page.getByRole('tab', { name: 'Skills' }).click();
  await expect(page.locator('.area-skills')).toBeVisible();
  // The memory panel follows the folder that was opened before it was shown.
  await expect(page.getByText('Open a folder first')).toHaveCount(0);
  const usage = page.getByRole('region', { name: 'Usage' });
  await expect(usage.getByText('Claude usage')).toBeVisible();
  await expect(usage.getByText('Antigravity usage')).toBeVisible();
  await expect(usage.getByText('Session (5h)', { exact: true })).toBeVisible();
  await expect(usage.getByText('Weekly', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'IDE', exact: true }).click();
  await expect(page.locator('.project-tabs')).toBeVisible();
});

test('Chat sidebar: rename a project (label only), then close it from the menu', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  await page.getByRole('button', { name: 'Chat', exact: true }).click();
  const group = page.getByRole('region', { name: 'fixture chats' });
  await group.getByRole('button', { name: 'More for fixture' }).click();
  await page.getByRole('menuitem', { name: 'Rename' }).click();
  const input = page.getByLabel('Rename fixture');
  await input.fill('My app');
  await input.press('Enter');
  await expect(page.getByRole('region', { name: 'My app chats' }).locator('.proj-name')).toHaveText('My app');

  await page.getByRole('region', { name: 'My app chats' }).getByRole('button', { name: 'More for My app' }).click();
  await page.getByRole('menuitem', { name: 'Close folder' }).click();
  await expect(page.getByText('No folder is open. Open one to start chatting about its code.')).toBeVisible();
  // The folder can be opened again from the same empty state.
  await page.getByRole('button', { name: 'Open folder…' }).click();
  await expect(page.getByRole('region', { name: 'My app chats' })).toBeVisible();
});
