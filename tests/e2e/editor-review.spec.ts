// In the built app: approvals:preview over real IPC (A), the "Include open file" chip following the editor (B), and
// editor:highlight decorations drawn by Monaco and cleared on edit (C). No agent is connected and no CLI runs: the
// highlight event is sent from the main process the same way the MCP tool's emitter sends it.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import type { OrbyteBridge } from '../../src/shared/ipc/api';
import { cleanupTempDirs, makeTempDir } from '../fixtures/temp-dirs';

let app: ElectronApplication;
let page: Page;

test.beforeEach(async () => {
  const base = makeTempDir(join(tmpdir(), 'orbyte-e2e-review-'));
  const ws = join(base, 'fixture');
  mkdirSync(join(ws, 'src'), { recursive: true });
  writeFileSync(join(ws, 'src', 'hello.ts'), 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\n');
  execFileSync('git', ['-c', 'user.name=e2e', '-c', 'user.email=e2e@orbyte.invalid', 'init', '-q', '-b', 'main'], { cwd: ws });
  const env = { ...process.env, ORBYTE_USER_DATA_DIR: join(base, 'userdata'), ORBYTE_E2E_WORKSPACE: ws } as Record<string, string>;
  delete env['ELECTRON_RENDERER_URL'];
  delete env['ELECTRON_RUN_AS_NODE'];
  app = await electron.launch({ args: ['.'], env });
  page = await app.firstWindow();
  await page.waitForSelector('.workbench');
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');
  await page.getByRole('treeitem', { name: /src/ }).getByRole('button').first().click();
  await page.getByRole('button', { name: /^hello.ts/ }).click();
  await expect(page.locator('.editor-host .view-lines')).toContainText('export const a');
});
test.afterEach(async () => {
  // Destroying the window skips the unsaved-changes prompt, so a test that leaves edits does not hold the close.
  await app?.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach((w) => w.destroy())).catch(() => undefined);
  await app?.close();
});

const UUID_A = '3f2b8c0e-0000-4000-8000-0000000000e1';
const UUID_B = '3f2b8c0e-0000-4000-8000-0000000000e2';

test('A: approvals:preview validates input and only serves waiting patches; the review view says so', async () => {
  const r = await page.evaluate(async ([t, p]) => {
    const o = (window as unknown as { orbyte: OrbyteBridge }).orbyte;
    return { unknown: await o.approvals.preview({ taskId: t!, patchId: p! }), bad: await o.approvals.preview({ taskId: '../x', patchId: p! } as never), extra: await o.approvals.preview({ taskId: t!, patchId: p!, path: 'x' } as never) };
  }, [UUID_A, UUID_B]);
  expect(r.unknown).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  expect(r.bad).toMatchObject({ ok: false, code: 'VALIDATION' });
  expect(r.extra).toMatchObject({ ok: false, code: 'VALIDATION' });

  // The "Review in editor" event opens the review over the editor; a patch that is not waiting cannot be decided.
  await page.evaluate(([t, p]) => window.dispatchEvent(new CustomEvent('orbyte:review-diff', { detail: { projectId: 'default', taskId: t, patchId: p, path: 'src/hello.ts' } })), [UUID_A, UUID_B]);
  const review = page.getByTestId('proposed-diff');
  await expect(review).toBeVisible();
  await expect(review.getByRole('alert')).toContainText('no longer waiting');
  await review.getByRole('button', { name: 'Close review' }).click();
  await expect(review).toHaveCount(0);
});

test('B: the Include open file chip follows the editor file and selection, and toggles', async () => {
  const chip = page.getByTestId('include-open-file');
  await expect(chip).toHaveAttribute('aria-pressed', 'true');
  await expect(chip).toContainText('hello.ts');
  // Select lines 2-3 in Monaco.
  await page.locator('.editor-host .view-lines').click();
  await page.keyboard.press('Control+Home');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Shift+ArrowDown');
  await page.keyboard.press('Shift+End');
  await expect(chip).toContainText('hello.ts:2-3');
  await chip.click();
  await expect(chip).toHaveAttribute('aria-pressed', 'false');
  await chip.click();
  await expect(chip).toHaveAttribute('aria-pressed', 'true');
});

test('C: editor:highlight draws labelled line decorations; an edit clears them', async () => {
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]!.webContents.send('editor:highlight', { projectId: 'default', path: 'src/hello.ts', ranges: [{ startLine: 2, endLine: 3, label: 'look here' }], clear: false, at: Date.now() });
  });
  await expect(page.getByTestId('agent-highlight-pill')).toContainText('1 range');
  await expect(page.locator('.editor-host .agent-highlight-line')).toHaveCount(2);
  await expect(page.getByTestId('agent-highlight-pill').getByRole('button', { name: 'L2–3 look here' })).toBeVisible();
  // A malformed event (path escaping the folder) is dropped by the renderer.
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]!.webContents.send('editor:highlight', { projectId: 'default', path: '../x.ts', ranges: [{ startLine: 1, endLine: 1 }], clear: false, at: Date.now() });
  });
  // Typing in the file clears the stale highlights.
  await page.locator('.editor-host .view-lines').click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type('// edit');
  await expect(page.getByTestId('agent-highlight-pill')).toHaveCount(0);
  await expect(page.locator('.editor-host .agent-highlight-line')).toHaveCount(0);
});

test('D: in the Agent layout an agent highlight brings the Code tab forward with the lines marked', async () => {
  const wb = page.locator('.workbench');
  await page.getByRole('button', { name: 'Agent', exact: true }).click();
  await expect(wb).toHaveAttribute('data-layout', 'chat');
  await page.locator('.side-tab', { hasText: 'Notes' }).click();
  await expect(wb).toHaveAttribute('data-side', 'notes');
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]!.webContents.send('editor:highlight', { projectId: 'default', path: 'src/hello.ts', ranges: [{ startLine: 3, endLine: 4 }], clear: false, at: Date.now() });
  });
  await expect(wb).toHaveAttribute('data-side', 'code');
  await expect(page.locator('.area-editor')).toBeVisible();
  await expect(page.locator('.editor-host .agent-highlight-line')).toHaveCount(2);
  // Another project's event changes nothing here.
  await page.locator('.side-tab', { hasText: 'Notes' }).click();
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]!.webContents.send('editor:highlight', { projectId: 'p9', path: 'src/hello.ts', ranges: [], open: true, clear: false, at: Date.now() });
  });
  await page.waitForTimeout(300);
  await expect(wb).toHaveAttribute('data-side', 'notes');
  await page.getByRole('button', { name: 'IDE', exact: true }).click(); // the layout is shared app-wide; leave it as found
});

test.afterAll(() => cleanupTempDirs());
