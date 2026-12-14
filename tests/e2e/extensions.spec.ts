// Extensions view in the built app: a viewer opens .xlsx and images; switching the Excel extension off in the
// Extensions view hides the spreadsheet view, and the switch survives a restart (stored in settings).
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { makeTempDir } from '../fixtures/temp-dirs';

let app: ElectronApplication;
let page: Page;
let env: Record<string, string>;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const S = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';

async function launch() {
  app = await electron.launch({ args: ['.'], env });
  page = await app.firstWindow();
  await page.waitForSelector('.workbench');
}

test.beforeEach(async () => {
  const base = makeTempDir(join(tmpdir(), 'orbyte-e2e-ext-'));
  const ws = join(base, 'fixture');
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, 'pic.png'), PNG);
  writeFileSync(
    join(ws, 'book.xlsx'),
    zipSync({
      'xl/workbook.xml': strToU8(`<workbook xmlns="${S}" xmlns:r="r"><sheets><sheet name="Sales" sheetId="1" r:id="rId1"/></sheets></workbook>`),
      'xl/worksheets/sheet1.xml': strToU8(`<worksheet xmlns="${S}"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Pens</t></is></c><c r="B1"><v>42</v></c></row></sheetData></worksheet>`),
    }),
  );
  env = { ...process.env, ORBYTE_USER_DATA_DIR: join(base, 'userdata'), ORBYTE_E2E_WORKSPACE: ws } as Record<string, string>;
  delete env['ELECTRON_RENDERER_URL'];
  delete env['ELECTRON_RUN_AS_NODE'];
  await launch();
});

test.afterEach(async () => {
  await app?.close();
});

test('viewers open xlsx and images; the Excel switch turns the spreadsheet view off and is remembered', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  await page.getByRole('button', { name: /^book\.xlsx/ }).click();
  const viewer = page.getByTestId('file-viewer');
  await expect(viewer).toHaveAttribute('data-kind', 'excel');
  await expect(viewer.getByRole('cell', { name: 'Pens' })).toBeVisible();
  await expect(viewer.getByRole('tab', { name: 'Sales' })).toBeVisible();
  await expect(page.getByTestId('editor-host')).toBeHidden();

  await page.getByRole('button', { name: /^pic\.png/ }).click();
  await expect(page.getByTestId('file-viewer')).toHaveAttribute('data-kind', 'image');
  await expect(page.getByText('1 × 1')).toBeVisible();

  await page.getByRole('button', { name: 'More views' }).click();
  await page.getByRole('menuitem', { name: 'Go to Extensions' }).click();
  const view = page.getByTestId('extensions-view');
  await expect(view).toBeVisible();
  await expect(view.locator('[data-ext]')).toHaveCount(27);
  await view.getByRole('switch', { name: /^Excel on$/ }).click();
  await expect(view.locator('[data-ext="excel"]')).toHaveAttribute('data-on', 'false');

  await app.close();
  await launch();
  await page.getByRole('button', { name: 'Open folder' }).click();
  await page.getByRole('button', { name: /^book\.xlsx/ }).click();
  await expect(page.getByTestId('viewer-off')).toContainText('Excel extension');
});
