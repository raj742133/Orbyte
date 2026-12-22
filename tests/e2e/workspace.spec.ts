// TESTING.md Phase 2 E2E: fixture edit + save, Git diff, terminal process cleanup, path security, in the built app.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import type { OrbyteBridge } from '../../src/shared/ipc/api';
import { cleanupTempDirs, makeTempDir } from '../fixtures/temp-dirs';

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
  const base = makeTempDir(join(tmpdir(), 'orbyte-e2e-ws-'));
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
  // Destroying the window skips the unsaved-changes prompt, so a test that leaves edits does not hold the close.
  await app?.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach((w) => w.destroy())).catch(() => undefined);
  await app?.close();
});

test('opens the fixture, edits and saves a file, and shows its Git diff', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');
  await expect(page.locator('.explorer-root')).toContainText('main');

  await page.getByRole('treeitem', { name: /src/ }).getByRole('button').first().click();
  await page.getByRole('button', { name: /^hello.ts/ }).click();
  await expect(page.getByRole('tab', { name: /hello\.ts/ })).toHaveAttribute('aria-selected', 'true');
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

  await expect(page.getByRole('button', { name: /^hello.ts/ }).locator('.git-badge')).toHaveText('M');
  await page.getByRole('button', { name: 'Show diff' }).click();
  const diff = page.getByTestId('git-diff');
  await expect(diff).toContainText('+export const added = 42;');
  await expect(diff).toContainText('src/hello.ts');

  // Per-change undo: the one hunk goes back to the committed text, on disk and in the open editor.
  await diff.getByRole('button', { name: 'Revert this change' }).first().click();
  await expect.poll(() => readFileSync(join(ws, 'src', 'hello.ts'), 'utf8')).not.toContain('export const added = 42;');
  expect(readFileSync(join(ws, 'src', 'hello.ts'), 'utf8').startsWith('export const greeting = "hello";\n')).toBe(true);
});

test('+ in the project strip opens the folder picker, names the tab after the folder and turns its dot green', async () => {
  // The + reuses the empty project (here the first one), then shows the picker (auto-resolved by ORBYTE_E2E_WORKSPACE).
  await page.getByRole('button', { name: 'Open another project' }).click();
  await expect(page.getByRole('tab', { name: 'fixture' })).toHaveAttribute('aria-selected', 'true');
  const view = page.locator('.project-view:not([hidden])');
  await expect(view.getByText('hello.ts').or(view.getByText('src'))).toBeVisible();
  await expect(page.locator('.project-dot[data-open]')).toHaveCount(1);
  // The same + now has no empty project to reuse, so it opens a second project and its picker.
  await page.getByRole('button', { name: 'Open another project' }).click();
  await expect(page.locator('.project-dot[data-open]')).toHaveCount(2);
});

test('there is no cap on open projects: six open, the strip scrolls and the ▾ menu lists and switches to all of them', async () => {
  for (let i = 1; i <= 6; i++) {
    await page.getByRole('button', { name: 'Open another project' }).click();
    await expect(page.locator('.topbar .project-tab')).toHaveCount(i);
  }
  await expect(page.locator('.toast, [role=alert]').filter({ hasText: /At most|No more projects/ })).toHaveCount(0);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(900, 700));
  const view = page.locator('.project-view:not([hidden])');
  const all = view.getByRole('button', { name: 'All open projects' });
  await expect(all).toBeVisible();
  // Nothing in the title bar overlaps: tabs end before the search pill, which ends before the layout switch.
  const box = (sel: string) => view.locator(sel).first().evaluate((e) => { const r = e.getBoundingClientRect(); return { l: r.left, r: r.right }; });
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeLessThanOrEqual(900); // the resize has reached the page
  const tabs = await box('.project-tabs');
  const title = await box('.topbar-title');
  const right = await box('.topbar-right');
  expect(tabs.r).toBeLessThanOrEqual(title.l + 1);
  expect(title.r).toBeLessThanOrEqual(right.l + 1);
  await all.click();
  const menu = view.getByRole('menu', { name: 'Open projects' });
  await expect(menu.getByRole('menuitemradio')).toHaveCount(6);
  const first = await view.locator('.project-tab').first().getAttribute('data-testid');
  await menu.getByRole('menuitemradio').first().click();
  await expect(view.locator('.project-tab[data-active]')).toHaveAttribute('data-testid', first!);
  await expect(menu).toHaveCount(0);
});

test('the Explorer ⋯ button opens the same menu as right-click, on screen', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  const item = page.getByRole('treeitem', { name: /README\.md/ });
  await item.hover();
  await item.getByRole('button', { name: 'More actions for README.md' }).click();
  const menu = page.getByRole('menu', { name: 'Actions for README.md' });
  await expect(menu).toBeVisible();
  for (const n of ['Rename', 'Duplicate', 'Copy path', 'Copy relative path', 'Delete']) await expect(menu.getByRole('menuitem', { name: n, exact: true })).toBeVisible();
  // The menu sits inside the window (it used to be placed relative to the panel and clipped away).
  const r = await menu.evaluate((e) => { const b = e.getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height }; });
  const vp = await page.evaluate(() => ({ w: innerWidth, h: innerHeight }));
  expect(r.x).toBeGreaterThanOrEqual(0);
  expect(r.x + r.w).toBeLessThanOrEqual(vp.w);
  expect(r.y + r.h).toBeLessThanOrEqual(vp.h);
  await menu.getByRole('menuitem', { name: 'Rename' }).click();
  await expect(page.getByLabel('Rename README.md')).toBeVisible();
  await page.keyboard.press('Escape');
});

test('the Agent sidebar group ⋯ button opens its menu', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  await page.getByRole('button', { name: 'Agent', exact: true }).click();
  await page.getByRole('button', { name: 'New group' }).click();
  await page.keyboard.press('Enter');
  const more = page.getByRole('button', { name: 'More for group New group' });
  await more.click();
  const menu = page.getByRole('menu', { name: 'New group group actions' });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: /Rename group/ })).toBeVisible();
  await menu.getByRole('menuitem', { name: /Delete group/ }).click();
  await expect(more).toHaveCount(0);
});

test('Assistant provider and model choices survive the periodic project refresh', async () => {
  const f = page.locator('form.connect');
  // The form shows only once an agent is picked.
  await expect(f).toHaveCount(0);
  await page.getByRole('button', { name: 'Connect Claude Code' }).click();
  await f.getByRole('checkbox', { name: /I understand/ }).check();
  await f.getByRole('button', { name: 'Connect' }).click();
  await page.getByRole('button', { name: 'Add provider' }).click();
  await page.getByRole('button', { name: 'Connect Antigravity' }).click();
  await f.locator('input[type=checkbox]').check();
  await f.getByRole('button', { name: 'Connect' }).click();
  // One Claude Code and one Antigravity provider: the composer's agent switch picks between them.
  const agy = page.getByRole('radio', { name: 'Antigravity' });
  await page.getByRole('radio', { name: 'Claude Code' }).click();
  await expect(page.getByRole('radio', { name: 'Claude Code' })).toHaveAttribute('aria-checked', 'true');
  await agy.click();
  await expect(agy).toHaveAttribute('aria-checked', 'true');
  await page.locator('select[aria-label="Model"]').selectOption('gemini-4-hydrogen');
  await page.locator('#asst-prompt').fill('draft kept');
  await page.waitForTimeout(5000); // longer than the 4 s project-list refresh that used to remount the pane
  await expect(agy).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('select[aria-label="Model"]')).toHaveValue('gemini-4-hydrogen');
  await expect(page.locator('#asst-prompt')).toHaveValue('draft kept');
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
  await page.getByRole('button', { name: 'Go to Terminal' }).click(); // the terminal panel starts collapsed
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
  await page.getByRole('button', { name: 'Go to Terminal' }).click(); // the terminal panel starts collapsed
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
    // Sign in is offered only after a failed run, so give the panel one.
    ipcMain.removeHandler('tasks:list');
    ipcMain.handle('tasks:list', () => ({ ok: true, data: [{ id: 'task-failed-1', workspaceId: 'w1', mode: 'approval-first', status: 'failed', createdAt: 1, updatedAt: 2 }] }));
  });
  await page.reload();
  await page.waitForSelector('.workbench');
  await page.getByRole('button', { name: 'Go to Assistant' }).click();
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.locator('.terminal-status')).toContainText('Running', { timeout: 10_000 });
  await expect(page.locator('.terminal-host .xterm-rows')).toContainText(/agy|Accessing workspace|trust the contents|Gemini \d|Navigate · enter/, { timeout: 15_000 }); // agy's full-screen UI redraws over the typed command
});

test('Explorer New file creates and opens a file, and the Assistant is docked beside the editor', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');
  // The Assistant is a side dock in the workspace view (left in the mirrored Orbyte design), not a separate full-screen page.
  const dock = await page.locator('.area-assistant').boundingBox();
  const editor = await page.locator('.area-editor').boundingBox();
  expect(dock && editor && (dock.x >= editor.x + editor.width - 1 || dock.x + dock.width <= editor.x + 1)).toBeTruthy();
  await expect(page.locator('.area-assistant .asst-main')).toBeVisible();

  await page.getByRole('button', { name: 'New file' }).click();
  await page.getByLabel('New file name').fill('src/created.ts');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('treeitem', { name: /created\.ts/ })).toBeVisible();
  expect(readFileSync(join(ws, 'src', 'created.ts'), 'utf8')).toBe('');
  await expect(page.getByLabel('New file name')).toBeHidden();
  // Never overwrites: creating the same name again is refused.
  await page.getByRole('button', { name: 'New file' }).click();
  await page.getByLabel('New file name').fill('README.md');
  await page.keyboard.press('Enter');
  await expect(page.locator('.explorer-new [role="alert"]')).toContainText('already exists');
  expect(readFileSync(join(ws, 'README.md'), 'utf8')).toBe('# Fixture\n');
});

test('Explorer creates folders, renames (tabs follow), and deletes to the trash after a confirm', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');

  await page.getByRole('button', { name: 'New folder' }).click();
  await page.getByLabel('New folder name').fill('made');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('treeitem', { name: /made/ })).toBeVisible();
  expect(existsSync(join(ws, 'made'))).toBe(true);

  // A name that is taken is refused and nothing is overwritten.
  await page.getByRole('button', { name: 'New folder' }).click();
  await page.getByLabel('New folder name').fill('src');
  await page.keyboard.press('Enter');
  await expect(page.locator('.explorer-new [role="alert"]')).toContainText('already exists');
  await page.keyboard.press('Escape');

  // Context menu on a folder -> New file prefilled with the folder path.
  await page.getByRole('treeitem', { name: /made/ }).locator('.tree-row').first().click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'New file' }).click();
  await page.getByLabel('New file name').fill('made/note.txt');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('treeitem', { name: /note\.txt/ })).toBeVisible();

  // Rename the folder: the open tab follows the new path.
  await page.getByRole('treeitem', { name: /made/ }).locator('.tree-row').first().click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Rename' }).click();
  await page.getByLabel('Rename made').fill('renamed');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('treeitem', { name: /renamed/ })).toBeVisible();
  expect(existsSync(join(ws, 'renamed', 'note.txt'))).toBe(true);
  expect(existsSync(join(ws, 'made'))).toBe(false);

  // Delete asks first: cancelling keeps it, accepting removes it.
  const row = () => page.getByRole('treeitem', { name: /renamed/ }).locator('.tree-row').first();
  await row().click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  expect(existsSync(join(ws, 'renamed'))).toBe(true);
  await row().click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Move to Recycle Bin' }).click();
  await expect(page.getByRole('treeitem', { name: /renamed/ })).toHaveCount(0);
  expect(existsSync(join(ws, 'renamed'))).toBe(false);
});

test('Ctrl+P opens a file by fuzzy name and Ctrl+Shift+F jumps to a matching line', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');

  await page.keyboard.press('Control+p');
  await page.getByLabel('Go to file').fill('hlo');
  await expect(page.getByRole('listbox', { name: 'Results' }).getByRole('option').first()).toContainText('hello.ts');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog', { name: 'Quick open' })).toHaveCount(0);
  await expect(page.getByRole('tab', { name: /hello\.ts/ })).toBeVisible();

  await page.keyboard.press('Control+Shift+f');
  await page.getByLabel('Search text').fill('GREETING');
  const hit = page.getByRole('listbox', { name: 'Results' }).getByRole('option').filter({ hasText: 'hello.ts:1' });
  await expect(hit).toBeVisible();
  await hit.click();
  await expect(page.getByRole('dialog', { name: 'Search in files' })).toHaveCount(0);

  await page.keyboard.press('Control+p');
  await expect(page.getByLabel('Go to file')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Quick open' })).toHaveCount(0);
});

test('Editor keeps several files open as tabs and never loses unsaved edits when switching', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');
  await page.getByRole('treeitem', { name: /src/ }).getByRole('button').first().click();
  await page.getByRole('button', { name: /^hello.ts/ }).click();
  await page.getByRole('button', { name: /^README.md/ }).click();
  await expect(page.getByRole('tablist', { name: 'Open files' }).getByRole('tab')).toHaveCount(2);
  await expect(page.getByRole('tab', { name: /README\.md/ })).toHaveAttribute('aria-selected', 'true');

  // Edit README, switch away to hello.ts, and come back: the unsaved text is still there.
  await page.locator('.editor-host .view-lines').click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type('UNSAVED-MARK');
  await page.getByRole('tab', { name: /hello\.ts/ }).click();
  await expect(page.locator('.view-lines')).toContainText('greeting');
  await expect(page.getByRole('tab', { name: /README\.md/ }).getByLabel('Unsaved changes')).toBeVisible();
  await page.getByRole('tab', { name: /README\.md/ }).click();
  await expect(page.locator('.view-lines')).toContainText('UNSAVED-MARK');
  await expect(page.locator('.statusbar')).toContainText(/Ln \d+, Col \d+/);
  expect(readFileSync(join(ws, 'README.md'), 'utf8')).toBe('# Fixture\n');

  // Closing a clean tab activates its neighbour; closing a dirty one asks first.
  await page.getByRole('button', { name: 'Close README.md' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByRole('tablist', { name: 'Open files' }).getByRole('tab')).toHaveCount(2);
  await page.getByRole('button', { name: 'Close README.md' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: "Don't save" }).click();
  await expect(page.getByRole('tablist', { name: 'Open files' }).getByRole('tab')).toHaveCount(1);
  await expect(page.getByRole('tab', { name: /hello\.ts/ })).toHaveAttribute('aria-selected', 'true');
});

test('Source control stages a saved change, shows the staged diff, and commits it', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');
  await page.getByRole('treeitem', { name: /src/ }).getByRole('button').first().click();
  await page.getByRole('button', { name: /^hello.ts/ }).click();
  await page.locator('.editor-host .view-lines').click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type('export const staged = 1;');
  await page.keyboard.press('Control+s');
  await expect(page.getByLabel('Unsaved changes')).toHaveCount(0);

  // Explorer and Source Control share one side panel; the rail switches to it.
  await page.getByRole('button', { name: 'More views' }).click(); // Source Control is under More
  await page.getByRole('menuitem', { name: 'Go to Source Control' }).click();
  const scm = page.getByRole('region', { name: 'Source control' });
  const commit = scm.getByRole('button', { name: /^Commit/ });
  await expect(scm.getByRole('list', { name: 'Changes' })).toContainText('hello.ts');
  await expect(commit).toBeDisabled();

  await scm.getByRole('button', { name: 'Stage src/hello.ts' }).click();
  await expect(scm.getByRole('list', { name: 'Staged changes' })).toContainText('hello.ts');
  await scm.getByRole('list', { name: 'Staged changes' }).getByRole('button', { name: /hello\.ts/ }).first().click();
  await expect(page.getByTestId('git-diff')).toContainText('+export const staged = 1;');

  await scm.getByLabel('Commit message').fill('add staged const');
  await expect(commit).toBeEnabled();
  await commit.click();
  await expect(scm.getByRole('status')).toHaveText('Committed.');
  await expect(scm.getByRole('list', { name: 'Staged changes' })).toHaveCount(0);
  expect(git(ws, 'log', '-1', '--format=%s').toString().trim()).toBe('add staged const');
});

test('terminals open in tabs and each keeps its own shell', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');
  await page.getByRole('button', { name: 'Go to Terminal' }).click(); // the terminal panel starts collapsed
  await page.getByRole('button', { name: 'New terminal' }).first().click();
  await expect(page.locator('.terminal-status')).toContainText('Running', { timeout: 20_000 });
  await page.getByRole('button', { name: 'New terminal' }).click();
  await expect(page.getByRole('tab', { name: /Terminal 2/ })).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.terminal-status')).toContainText('Running', { timeout: 20_000 });
  await page.getByRole('tab', { name: /Terminal 1/ }).click();
  await expect(page.getByRole('tab', { name: /Terminal 1/ })).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('button', { name: 'Close terminal 2' }).click();
  await expect(page.getByRole('tablist', { name: 'Terminals' }).getByRole('tab')).toHaveCount(1);
  await page.getByRole('button', { name: 'Kill terminal' }).click();
  await expect(page.locator('.terminal-status')).toContainText('Exited', { timeout: 20_000 });
});

test('command palette runs commands, Go to line moves the caret, and the bottom panel switches views', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');
  await page.keyboard.press('Control+p');
  await page.getByLabel('Go to file').fill('hello');
  // The file list loads in the background; under load Enter could land before hello.ts is listed.
  await expect(page.getByRole('listbox', { name: 'Results' }).getByRole('option').first()).toContainText('hello.ts');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('tab', { name: /hello\.ts/ })).toBeVisible();

  await page.keyboard.press('Control+Shift+p');
  await page.getByRole('textbox', { name: 'Command' }).fill('save all');
  await expect(page.getByRole('listbox', { name: 'Commands' }).getByRole('option').first()).toContainText('Save All');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Command palette' })).toHaveCount(0);

  await page.keyboard.press('Control+g');
  await page.getByLabel('Line number').fill('1');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog', { name: 'Go to line' })).toHaveCount(0);

  await page.getByRole('button', { name: 'Go to Terminal' }).click(); // the terminal panel starts collapsed
  await page.getByRole('button', { name: 'Problems' }).click();
  await expect(page.getByRole('button', { name: 'Problems' })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Output' }).click();
  await expect(page.getByText('No agent output yet.')).toBeVisible();
  await page.getByRole('button', { name: 'Terminal', exact: true }).click();
});

test('Explorer row ⋯ menu offers Rename, Delete, Duplicate and copy actions; editor tabs have a context menu', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');
  await page.getByRole('treeitem', { name: /README\.md/ }).hover();
  await page.getByRole('button', { name: 'More actions for README.md' }).click();
  const menu = page.getByRole('menu');
  for (const n of ['Rename', 'Delete', 'Duplicate', 'Copy path', 'Copy relative path']) {
    await expect(menu.getByRole('menuitem', { name: n })).toBeVisible();
  }
  await menu.getByRole('menuitem', { name: 'Duplicate' }).click();
  await expect(page.getByRole('treeitem', { name: /README copy\.md/ })).toBeVisible();
  await expect.poll(() => readFileSync(join(ws, 'README copy.md'), 'utf8')).toBe('# Fixture\n');

  const tabs = page.getByRole('tablist', { name: 'Open files' });
  await tabs.getByRole('tab').first().click({ button: 'right' });
  const tabMenu = page.getByRole('menu', { name: 'Tab actions' });
  await expect(tabMenu.getByRole('menuitem', { name: 'Close others' })).toBeVisible();
  await tabMenu.getByRole('menuitem', { name: 'Close all' }).click();
  await expect(tabs.getByRole('tab')).toHaveCount(0);
});

test('menu bar: File lists its actions and View opens the command palette and switches panes', async () => {
  await page.keyboard.press('Escape'); // close any overlay a previous test left open
  await expect(page.locator('.finder-backdrop')).toHaveCount(0);
  const bar = page.getByRole('menubar', { name: 'Application menu' });
  await bar.getByRole('menuitem', { name: 'File' }).click();
  const file = page.getByRole('menu', { name: 'File' });
  for (const n of ['Open Folder…', 'Save Ctrl+S', 'Save All Ctrl+Shift+S', 'Close Editor Ctrl+W']) {
    await expect(file.getByRole('menuitem', { name: n })).toBeVisible();
  }
  // Hovering a sibling while a menu is open switches to it; Escape closes.
  await bar.getByRole('menuitem', { name: 'View' }).hover();
  await expect(page.getByRole('menu', { name: 'View' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu', { name: 'View' })).toHaveCount(0);

  await bar.getByRole('menuitem', { name: 'View' }).click();
  await page.getByRole('menu', { name: 'View' }).getByRole('menuitem', { name: /^Command Palette/ }).click();
  await expect(page.getByRole('dialog', { name: 'Command palette' })).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Command palette' }).locator('input')).toBeFocused(); // Escape is handled on the input
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Command palette' })).toHaveCount(0);

  await bar.getByRole('menuitem', { name: 'View' }).click();
  await expect(page.getByRole('menu', { name: 'View' })).toBeVisible();
  await expect(page.getByRole('menu', { name: 'View' }).getByRole('menuitem', { name: 'Browser' })).toBeVisible();
  await expect(page.getByRole('menu', { name: 'View' }).getByRole('menuitem', { name: 'Preview' })).toHaveCount(0);
});

test('file watcher: files changed outside the app appear in the tree and refresh a clean open editor', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');
  await page.getByRole('treeitem', { name: /src/ }).getByRole('button').first().click();
  await page.getByRole('button', { name: /^hello\.ts/ }).click();
  await expect(page.locator('.view-lines')).toContainText('greeting');

  writeFileSync(join(ws, 'src', 'external.ts'), 'export const x = 1;\n');
  await expect(page.locator('.explorer .tree-row[title="src/external.ts"]')).toBeVisible({ timeout: 15_000 });

  writeFileSync(join(ws, 'src', 'hello.ts'), 'export const replaced = true;\n');
  await expect(page.locator('.view-lines')).toContainText('replaced', { timeout: 15_000 });
});

test('chat history: search, open, rename and delete from the History dropdown', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');
  await app.evaluate(({ ipcMain }) => {
    const rows = [
      { id: 'task-a', workspaceId: 'w1', mode: 'approval-first', status: 'completed', title: 'Fix the login bug', createdAt: 2000, updatedAt: 2001 },
      { id: 'task-b', workspaceId: 'w1', mode: 'approval-first', status: 'failed', title: 'Explain the build', createdAt: 1000, updatedAt: 1001 },
    ];
    ipcMain.removeHandler('tasks:list');
    ipcMain.handle('tasks:list', () => ({ ok: true, data: rows }));
    ipcMain.removeHandler('tasks:events');
    ipcMain.handle('tasks:events', () => ({ ok: true, data: [] }));
    ipcMain.removeHandler('tasks:rename');
    ipcMain.handle('tasks:rename', (_e, req: { taskId: string; title: string }) => {
      const row = rows.find((r) => r.id === req.taskId);
      if (row) row.title = req.title;
      return row ? { ok: true, data: row } : { ok: false, code: 'NOT_FOUND', message: 'missing' };
    });
    ipcMain.removeHandler('tasks:delete');
    ipcMain.handle('tasks:delete', (_e, req: { taskId: string }) => {
      const i = rows.findIndex((r) => r.id === req.taskId);
      if (i >= 0) rows.splice(i, 1);
      return { ok: true, data: { deleted: i >= 0 } };
    });
  });
  await page.reload();
  await page.waitForSelector('.workbench');

  const menu = page.locator('.hist-menu');
  await page.getByRole('button', { name: 'Chat history' }).click();
  await expect(menu.locator('.hist-item')).toHaveCount(2);
  await expect(menu).toContainText('Fix the login bug');
  await expect(menu).toContainText('Done');
  await expect(menu).toContainText('Failed');

  // search
  await menu.getByLabel('Search chats').fill('build');
  await expect(menu.locator('.hist-item')).toHaveCount(1);
  await menu.getByLabel('Search chats').fill('zzz');
  await expect(menu).toContainText('No chats match');
  await menu.getByLabel('Search chats').fill('');

  // rename
  await menu.getByRole('button', { name: 'Rename Fix the login bug' }).click();
  await menu.getByLabel('Chat title').fill('Login work');
  await menu.getByLabel('Chat title').press('Enter');
  await expect(menu).toContainText('Login work');
  await expect(menu).not.toContainText('Fix the login bug');

  // delete needs a second click
  await menu.getByRole('button', { name: 'Delete Explain the build' }).click();
  await expect(menu.locator('.hist-item')).toHaveCount(2);
  await menu.getByRole('button', { name: 'Confirm delete Explain the build' }).click();
  await expect(menu.locator('.hist-item')).toHaveCount(1);

  // open closes the dropdown
  await menu.getByRole('button', { name: /Login work/ }).first().click();
  await expect(page.locator('.hist-menu')).toHaveCount(0);
});

// Remove this file's temp dirs (workspace, user data) after the app has closed.
test.afterAll(() => cleanupTempDirs());
