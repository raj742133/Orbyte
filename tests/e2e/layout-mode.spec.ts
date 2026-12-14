// Agent layout toggle in the built app (stored value 'chat'): IDE <-> Agent, side tabs, Full width, persistence across a restart, and the native Browser
// view sitting beside the Assistant (local http server only; no real site is contacted).
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { cleanupTempDirs, makeTempDir } from '../fixtures/temp-dirs';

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
  base = makeTempDir(join(tmpdir(), 'orbyte-e2e-layout-'));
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

  await page.getByRole('button', { name: 'Agent', exact: true }).click();
  await expect(wb).toHaveAttribute('data-layout', 'chat');
  await expect(wb).toHaveAttribute('data-view', 'chat');
  await expect(page.locator('.area-assistant')).toBeVisible();
  await expect(page.locator('.area-editor')).toBeHidden();
  await expect(page.locator('.area-terminal')).toBeHidden();

  // Assistant and side pane side by side (the Orbyte design mirrors the sides), both with real size.
  const a = await rect('.area-assistant');
  const s = await rect('.area-draw');
  expect(a.w).toBeGreaterThan(300);
  expect(s.w).toBeGreaterThan(300);
  expect(s.x >= a.x + a.w - 2 || s.x + s.w <= a.x + 2).toBe(true);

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
  await page.getByRole('button', { name: 'Agent', exact: true }).click();
  await page.getByRole('tab', { name: 'Browser' }).click();
  const address = page.getByLabel('Browser address or search');
  await address.fill(origin.replace('http://', ''));
  await address.press('Enter');
  await expect.poll(async () => (await views())[0]?.visible, { timeout: 15_000 }).toBe(true);
  const [v] = await views();
  const a = await rect('.area-assistant');
  expect(v!.width).toBeGreaterThan(200);
  expect(v!.height).toBeGreaterThan(150);
  expect(v!.x >= a.x + a.w - 4 || v!.x + v!.width <= a.x + 4).toBe(true); // beside the Assistant (either side), not over it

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
  await page.getByRole('button', { name: 'Agent', exact: true }).click();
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

test('Agent layout: Skills tab, usage meters, and a single add-project spot (the sidebar; the bottom strip is IDE only)', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.project-tabs')).toBeVisible();
  await page.getByRole('button', { name: 'Agent', exact: true }).click();
  await expect(page.locator('.project-tabs')).toBeHidden();
  // The top bar keeps the everyday panes as tabs; Changes & Git, Skills, Missions and Help are under More.
  const sideTabs = await page.getByRole('tablist', { name: 'Side pane' }).getByRole('tab').allTextContents();
  expect(sideTabs.map((t) => t.trim())).toEqual(['Code', 'Board', 'Browser', 'Notes', 'Extensions']);
  await page.getByRole('tablist', { name: 'Side pane' }).getByRole('button', { name: 'More views' }).click();
  const more = await page.getByRole('menu', { name: 'More views' }).getByRole('menuitem').allTextContents();
  expect(more.map((t) => t.trim())).toEqual(['Changes & Git', 'Skills', 'Missions', 'HelpF1']);
  await page.getByRole('menuitem', { name: 'Skills' }).click();
  await expect(page.locator('.area-skills')).toBeVisible();
  await expect(page.getByRole('tablist', { name: 'Side pane' }).getByRole('button', { name: 'More views' })).toHaveAttribute('aria-current', 'true');
  // The memory panel follows the folder that was opened before it was shown.
  await expect(page.getByText('Open a folder first')).toHaveCount(0);
  const usage = page.getByRole('region', { name: 'Usage' });
  // Opt-in: nothing is read until the user turns it on.
  await expect(usage.getByRole('heading', { name: 'Usage limits' })).toBeVisible();
  await usage.getByRole('button', { name: 'Show usage limits' }).click();
  // A compact footer: one summary line per agent; the full meters open above it without pushing the chat list.
  const chats = await rect('.chat-tree');
  await usage.getByRole('button', { name: 'Usage details' }).click();
  expect((await rect('.chat-tree')).h).toBeCloseTo(chats.h, 0);
  await expect(usage.getByText('Claude usage')).toBeVisible();
  await expect(usage.getByText('Antigravity usage')).toBeVisible();
  await expect(usage.getByText('Session (5h)', { exact: true })).toBeVisible();
  await expect(usage.getByText('Weekly', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'IDE', exact: true }).click();
  await expect(page.locator('.project-tabs')).toBeVisible();
});

test('Agent sidebar: rename a project (label only), then close it from the menu', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  await page.getByRole('button', { name: 'Agent', exact: true }).click();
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

test('Agent layout: menus and shortcuts open panes here (Source control in Changes & Git, the terminal in Code) and never switch layouts', async () => {
  const wb = page.locator('.workbench');
  await page.getByRole('button', { name: 'Open folder' }).click();
  await page.getByRole('button', { name: 'Agent', exact: true }).click();
  await expect(wb).toHaveAttribute('data-layout', 'chat');

  // View > Source Control: the Git tab of Changes & Git.
  await page.getByRole('menuitem', { name: 'View' }).click();
  await page.getByRole('menuitem', { name: 'Source Control' }).click();
  await expect(wb).toHaveAttribute('data-layout', 'chat');
  await expect(wb).toHaveAttribute('data-side', 'session');
  await expect(wb).toHaveAttribute('data-changestab', 'git');
  await expect(page.locator('.area-scm')).toBeVisible();
  await expect(page.locator('.side-title')).toContainText('Changes & Git');
  await page.getByRole('tab', { name: 'Changes', exact: true }).click();
  await expect(page.locator('.area-session')).toBeVisible();
  await expect(page.locator('.area-scm')).toBeHidden();

  // Command bar "go to git" lands in the same place.
  await page.keyboard.press('Alt+Space');
  await page.getByLabel('What do you want to do?').fill('go to git');
  await page.keyboard.press('Enter');
  await expect(wb).toHaveAttribute('data-changestab', 'git');
  await expect(wb).toHaveAttribute('data-layout', 'chat');

  // Ctrl+` and View > Terminal: the terminal opens under the editor in the Code pane.
  await page.locator('.asst textarea').first().focus().catch(() => undefined);
  await page.keyboard.press('Control+Backquote');
  await expect(wb).toHaveAttribute('data-layout', 'chat');
  await expect(wb).toHaveAttribute('data-side', 'code');
  await expect(page.locator('.area-terminal')).toBeVisible();
  await expect(page.locator('.area-editor')).toBeVisible();
  const ed = await rect('.area-editor');
  const term = await rect('.area-terminal');
  expect(term.y).toBeGreaterThanOrEqual(ed.y + ed.h - 2);
  await page.keyboard.press('Control+Backquote');
  await expect(page.locator('.area-terminal')).toBeHidden();
  for (const item of ['Explorer', 'Terminal', 'Board', 'Missions', 'Changes']) {
    await page.getByRole('menuitem', { name: 'View' }).click();
    await page.getByRole('menuitem', { name: item === 'Explorer' ? 'Code (Explorer)' : item, exact: true }).click();
    await expect(wb).toHaveAttribute('data-layout', 'chat');
  }
  // Alt+7 (dock order: Extensions) also stays here, in the side pane.
  await page.keyboard.press('Alt+7');
  await expect(wb).toHaveAttribute('data-layout', 'chat');
  await expect(wb).toHaveAttribute('data-side', 'extensions');
});

test('IDE dock: seven everyday views; Source Control, Changes, Missions, Skills, Editor and Help under More; Search in the Explorer', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  const names = await page.locator('.rail > .rail-btn, .rail > .rail-more > .rail-btn').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')));
  expect(names).toEqual(['Go to Code', 'Go to Assistant', 'Go to Terminal', 'Go to Board', 'Go to Browser', 'Go to Notes', 'Go to Extensions', 'More views', 'Settings']);
  await page.getByRole('button', { name: 'More views' }).click();
  const more = await page.locator('.rail-more-menu [role=menuitem]').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')));
  expect(more).toEqual(['Go to Source Control', 'Go to Changes', 'Go to Missions', 'Go to Skills', 'Go to Editor', 'Go to Help']);
  await page.getByRole('menuitem', { name: 'Go to Changes' }).click();
  await expect(page.locator('.workbench')).toHaveAttribute('data-view', 'session');
  // Ctrl+Shift+F still opens Find in files from any view, with the keyboard in its search field.
  await page.keyboard.press('Control+Shift+F');
  await expect(page.locator('.finder')).toBeVisible();
  await expect(page.locator('.finder-input')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('.finder')).toBeHidden();
  // Missions and Help from the More menu; the More button is marked while one of its views shows.
  await page.getByRole('button', { name: 'More views' }).click();
  await page.getByRole('menuitem', { name: 'Go to Missions' }).click();
  await expect(page.locator('.workbench')).toHaveAttribute('data-view', 'missions');
  await expect(page.getByRole('button', { name: 'More views' })).toHaveAttribute('aria-current', 'true');
  await page.getByRole('button', { name: 'More views' }).click();
  await page.getByRole('menuitem', { name: 'Go to Help' }).click();
  await expect(page.locator('.workbench')).toHaveAttribute('data-view', 'help');
  // The search button sits in the Code view's Explorer.
  await page.getByRole('button', { name: 'Go to Code' }).click();
  await page.getByRole('region', { name: 'Explorer' }).getByRole('button', { name: 'Search in files' }).click();
  await expect(page.locator('.finder')).toBeVisible();
});

test('forks are nested under their parent with a fork mark and a count', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  await page.getByRole('button', { name: 'Agent', exact: true }).click();
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('tasks:list');
    ipcMain.handle('tasks:list', () => ({
      ok: true,
      data: [
        { id: 'f1', workspaceId: 'w1', mode: 'approval-first', status: 'completed', title: 'Fork of Fix the login bug', createdAt: 3, updatedAt: 3 },
        { id: 'p1', workspaceId: 'w1', mode: 'approval-first', status: 'completed', title: 'Fix the login bug', createdAt: 1, updatedAt: 2 },
        { id: 'o1', workspaceId: 'w1', mode: 'approval-first', status: 'completed', title: 'Other chat', createdAt: 2, updatedAt: 2 },
      ],
    }));
  });
  const group = page.getByRole('region', { name: 'fixture chats' });
  await expect(group.locator('.side-item-text', { hasText: 'Fork of Fix the login bug' })).toBeVisible({ timeout: 10_000 });
  const rows = await group.locator('.side-list .history-row .side-item-text').allTextContents();
  expect(rows.indexOf('Fork of Fix the login bug')).toBe(rows.indexOf('Fix the login bug') + 1);
  const fork = group.locator('.history-row[data-fork]');
  await expect(fork).toHaveCount(1);
  await expect(fork.getByRole('img', { name: 'Forked from Fix the login bug' })).toBeVisible();
  await expect(group.getByLabel('1 fork')).toBeVisible();
  // Past chats (Ctrl+Y) nests it the same way.
  await page.locator('.chat-tree-head').click();
  await page.keyboard.press('Control+y');
  await expect(page.getByRole('dialog', { name: 'Past chats' }).locator('li[data-fork]')).toHaveCount(1);
});

test('missing CLIs (stubbed check): setup cards, the no-agent card on Send, Auto off, and the first-run dialog from Help', async () => {
  await page.evaluate(() => localStorage.setItem('orbyte:e2e-tools', JSON.stringify({ claude: { installed: false, version: null, signedIn: null }, agy: { installed: false, version: null, signedIn: null }, git: { installed: true, version: '2.47.0' } })));
  await page.reload();
  await page.waitForSelector('.workbench');
  // Welcome (no folder yet): both agents missing, with the official commands to copy.
  await expect(page.getByTestId('setup-state-claude').first()).toHaveText(/Not installed/);
  await expect(page.getByTestId('setup-state-agy').first()).toHaveText(/Not installed/);
  await expect(page.getByText('irm https://claude.ai/install.ps1 | iex').first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Check again' }).first()).toBeVisible();

  // With a folder and no agent connected: Send explains instead of doing nothing.
  await page.getByRole('button', { name: 'Open folder' }).click();
  await page.getByRole('button', { name: 'Go to Assistant' }).click();
  await expect(page.getByTestId('card-tool-claude').first()).toHaveText(/Not installed/);
  const box = page.locator('.composer textarea').first();
  await box.fill('hello');
  await box.press('Enter');
  await expect(page.getByTestId('no-agent-card')).toBeVisible();
  await expect(page.getByTestId('no-agent-card')).toContainText('Connect an agent to send this');
  await expect(box).toHaveValue('hello');

  // Sign in for a missing CLI never types into the terminal: it opens the setup instead.
  await page.getByRole('menuitem', { name: 'Help' }).click();
  await page.getByRole('menuitem', { name: 'Set Up Agents…' }).click();
  const dlg = page.getByRole('dialog', { name: 'Connect your agents' });
  await expect(dlg).toBeVisible();
  await expect(dlg.getByTestId('setup-state-claude')).toHaveText(/Not installed/);
  const onb = page.locator('.onboarding');
  await onb.getByRole('button', { name: 'Back' }).click();
  await onb.getByRole('button', { name: 'Back' }).click();
  await expect(page.getByRole('dialog', { name: 'Make it yours' })).toBeVisible();
  await page.getByRole('button', { name: 'Skip' }).click();
  await expect(page.locator('.onboarding')).toHaveCount(0);

  // Installed but signed out: Sign in is offered.
  await page.evaluate(() => localStorage.setItem('orbyte:e2e-tools', JSON.stringify({ claude: { installed: true, version: '2.1.325', signedIn: false }, agy: { installed: false, version: null, signedIn: null }, git: { installed: true, version: '2.47.0' } })));
  await page.getByRole('menuitem', { name: 'Help' }).click();
  await page.getByRole('menuitem', { name: 'Set Up Agents…' }).click();
  const d2 = page.getByRole('dialog', { name: 'Connect your agents' });
  await expect(d2.getByTestId('setup-state-claude')).toHaveText(/not signed in/);
  await expect(d2.getByRole('button', { name: 'Sign in' })).toBeVisible();
  await page.evaluate(() => localStorage.removeItem('orbyte:e2e-tools'));
});

// Remove this file's temp dirs (workspace, user data) after the app has closed.
test.afterAll(() => cleanupTempDirs());
