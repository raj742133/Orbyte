// Everyday editor behaviour in the built app: undo survives switching tabs, closing a dirty tab asks first and a
// closed tab can be reopened, a file changed on disk under unsaved edits shows a banner, Markdown has a preview,
// and Settings > Editor applies word wrap.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { makeTempDir } from '../fixtures/temp-dirs';

let app: ElectronApplication;
let page: Page;
let ws: string;

test.beforeEach(async () => {
  const base = makeTempDir(join(tmpdir(), 'orbyte-e2e-polish-'));
  ws = join(base, 'fixture');
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(ws, 'b.ts'), 'export const b = 2;\n');
  writeFileSync(join(ws, 'other.md'), '# Other\n');
  writeFileSync(join(ws, 'README.md'), '# Hello\n\nSome **bold** text and a [link](other.md).\n\n- [x] done\n- todo\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n<script>bad()</script>\n');
  const env = { ...process.env, ORBYTE_USER_DATA_DIR: join(base, 'userdata'), ORBYTE_E2E_WORKSPACE: ws } as Record<string, string>;
  delete env['ELECTRON_RENDERER_URL'];
  delete env['ELECTRON_RUN_AS_NODE'];
  app = await electron.launch({ args: ['.'], env });
  page = await app.firstWindow();
  await page.waitForSelector('.workbench');
  await page.getByRole('button', { name: 'Open folder' }).click();
});

test.afterEach(async () => {
  // Destroying the window skips the unsaved-changes prompt, so a test that leaves edits does not hold the close.
  await app?.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach((w) => w.destroy())).catch(() => undefined);
  await app?.close();
});

const editorText = () => page.locator('.editor-host .view-lines');
const tab = (name: string) => page.getByRole('tab', { name: new RegExp(`^${name.replace('.', '\\.')}`) });

test('undo survives switching tabs; closing a dirty tab asks; Ctrl+Shift+T reopens it', async () => {
  await page.getByRole('button', { name: /^a\.ts/ }).click();
  await expect(editorText()).toContainText('export const a = 1;');
  await page.locator('.editor-host .view-lines').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' // edited');
  await expect(editorText()).toContainText('// edited');

  await page.getByRole('button', { name: /^b\.ts/ }).click();
  await expect(editorText()).toContainText('export const b = 2;');
  await tab('a.ts').click();
  await expect(editorText()).toContainText('// edited');
  await page.locator('.editor-host .view-lines').click();
  await page.keyboard.press('Control+Z');
  await expect(editorText()).not.toContainText('// edited'); // the undo history was kept across the switch

  await page.keyboard.type(' x');
  await page.keyboard.press('Control+W');
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toContainText('a.ts has unsaved changes');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(tab('a.ts')).toBeVisible(); // Cancel keeps the tab
  await page.locator('.editor-host .view-lines').click();
  await page.keyboard.press('Control+W');
  await page.getByRole('alertdialog').getByRole('button', { name: "Don't save" }).click();
  await expect(tab('a.ts')).toHaveCount(0);
  expect(readFileSync(join(ws, 'a.ts'), 'utf8')).toBe('export const a = 1;\n');

  await page.locator('.editor-host .view-lines').click();
  await page.keyboard.press('Control+Shift+T');
  await expect(tab('a.ts')).toBeVisible();
});

test('a file changed on disk under unsaved edits shows a banner; Keep my edits then saves over it', async () => {
  await page.getByRole('button', { name: /^a\.ts/ }).click();
  await page.locator('.editor-host .view-lines').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' // mine');
  writeFileSync(join(ws, 'a.ts'), 'export const a = 99;\n');
  await page.keyboard.press('Control+S'); // the save is refused as a conflict and the banner appears
  const banner = page.getByTestId('disk-changed');
  await expect(banner).toContainText('changed on disk');
  await banner.getByRole('button', { name: 'Keep my edits' }).click();
  await expect(banner).toHaveCount(0);
  await page.locator('.editor-host .view-lines').click();
  await page.keyboard.press('Control+S');
  await expect.poll(() => readFileSync(join(ws, 'a.ts'), 'utf8')).toContain('// mine');
});

test('Markdown preview renders the file safely and follows relative links', async () => {
  await page.getByRole('button', { name: /^README\.md/ }).click();
  const modes = page.getByRole('radiogroup', { name: 'Markdown view' });
  await modes.getByRole('radio', { name: 'Split' }).click();
  const preview = page.getByTestId('md-preview');
  await expect(preview.getByRole('heading', { name: 'Hello', level: 1 })).toBeVisible();
  await expect(preview.locator('strong')).toHaveText('bold');
  await expect(preview.getByRole('cell', { name: '2' })).toBeVisible();
  await expect(preview.getByRole('checkbox', { name: 'Done' })).toBeChecked();
  await expect(preview.locator('script')).toHaveCount(0);
  await expect(preview).toContainText('<script>bad()</script>');
  await expect(page.getByTestId('editor-host')).toBeVisible();

  await modes.getByRole('radio', { name: 'Preview' }).click();
  await expect(page.getByTestId('editor-host')).toBeHidden();
  await preview.getByRole('link', { name: 'link' }).click();
  await expect(tab('other.md')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('md-preview').getByRole('heading', { name: 'Other' })).toBeVisible();
});

test('Alt+Z turns word wrap on (Settings > Editor)', async () => {
  writeFileSync(join(ws, 'long.ts'), `export const s = '${'x'.repeat(600)}';\n`);
  await page.getByRole('button', { name: /^long\.ts/ }).click().catch(async () => {
    await page.keyboard.press('Control+P');
    await page.keyboard.type('long.ts');
    await page.keyboard.press('Enter');
  });
  await expect(editorText()).toContainText('export const s');
  await expect(page.locator('.editor-host .view-line')).toHaveCount(2);
  await page.locator('.editor-host .view-lines').click();
  await page.keyboard.press('Alt+Z');
  await expect.poll(() => page.locator('.editor-host .view-line').count()).toBeGreaterThan(2);
});
