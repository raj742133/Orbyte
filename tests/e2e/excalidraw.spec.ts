// Excalidraw drawing board in the built app: a .excalidraw file opens on the board, drawing and Ctrl+S write the scene back,
// and nothing is blocked by the CSP (fonts and the board itself load from the app, no network host is contacted).
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { cleanupTempDirs, makeTempDir } from '../fixtures/temp-dirs';

let app: ElectronApplication;
let page: Page;
let ws: string;
const consoleLines: string[] = [];
const failedRequests: string[] = [];

const scene = {
  type: 'excalidraw',
  version: 2,
  source: 'orbyte-test',
  elements: [
    { id: 'box1', type: 'rectangle', x: 100, y: 100, width: 200, height: 80, angle: 0, strokeColor: '#1e1e1e', backgroundColor: 'transparent', fillStyle: 'solid', strokeWidth: 2, strokeStyle: 'solid', roughness: 1, opacity: 100, groupIds: [], frameId: null, roundness: { type: 3 }, seed: 1, version: 1, versionNonce: 1, isDeleted: false, boundElements: null, updated: 1, link: null, locked: false },
    { id: 'label1', type: 'text', x: 120, y: 125, width: 160, height: 25, angle: 0, strokeColor: '#1e1e1e', backgroundColor: 'transparent', fillStyle: 'solid', strokeWidth: 2, strokeStyle: 'solid', roughness: 1, opacity: 100, groupIds: [], frameId: null, roundness: null, seed: 2, version: 1, versionNonce: 2, isDeleted: false, boundElements: null, updated: 1, link: null, locked: false, text: 'Hello Orbyte', fontSize: 20, fontFamily: 5, textAlign: 'left', verticalAlign: 'top', containerId: null, originalText: 'Hello Orbyte', autoResize: true, lineHeight: 1.25 },
  ],
  appState: { viewBackgroundColor: '#ffffff' },
  files: {},
};

test.beforeEach(async () => {
  const base = makeTempDir(join(tmpdir(), 'orbyte-e2e-excali-'));
  ws = join(base, 'fixture');
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, 'diagram.excalidraw'), JSON.stringify(scene, null, 2));
  const env = { ...process.env, ORBYTE_USER_DATA_DIR: join(base, 'userdata'), ORBYTE_E2E_WORKSPACE: ws } as Record<string, string>;
  delete env['ELECTRON_RENDERER_URL'];
  delete env['ELECTRON_RUN_AS_NODE'];
  app = await electron.launch({ args: ['.'], env });
  page = await app.firstWindow();
  consoleLines.length = 0;
  failedRequests.length = 0;
  page.on('console', (m) => consoleLines.push(m.text()));
  page.on('requestfailed', (r) => failedRequests.push(r.url()));
  page.on('response', (r) => {
    if (r.status() >= 400) failedRequests.push(`${r.status()} ${r.url()}`);
  });
  await page.waitForSelector('.workbench');
});
test.afterEach(async () => {
  await app?.close();
});

test('opens a .excalidraw file on the drawing board, draws, and saves it back', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  await page.getByRole('button', { name: /^diagram.excalidraw/ }).click();
  const board = page.getByTestId('excalidraw-host');
  await expect(board.locator('canvas.interactive')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('editor-host')).toBeHidden();
  // Opening is not an edit.
  await expect(page.getByRole('tab', { name: /diagram\.excalidraw/ }).getByLabel('Unsaved changes')).toHaveCount(0);

  // Draw a rectangle with the toolbar tool and a drag.
  const box = (await board.locator('canvas.interactive').boundingBox())!;
  await board.getByTestId('toolbar-rectangle').click({ force: true });
  // Inside the canvas whatever its size (the default Orbyte design gives the editor a shorter card).
  await page.mouse.move(box.x + 60, box.y + box.height * 0.45);
  await page.mouse.down();
  await page.mouse.move(box.x + 180, box.y + box.height * 0.7, { steps: 5 });
  await page.mouse.up();
  await expect(page.getByRole('tab', { name: /diagram\.excalidraw/ }).getByLabel('Unsaved changes')).toHaveCount(1, { timeout: 5_000 });

  await page.keyboard.press('Control+s');
  await expect(page.getByRole('tab', { name: /diagram\.excalidraw/ }).getByLabel('Unsaved changes')).toHaveCount(0, { timeout: 5_000 });
  const saved = JSON.parse(readFileSync(join(ws, 'diagram.excalidraw'), 'utf8')) as { type: string; elements: Array<{ type: string; isDeleted: boolean }> };
  expect(saved.type).toBe('excalidraw');
  expect(saved.elements.filter((e) => !e.isDeleted && e.type === 'rectangle')).toHaveLength(2);

  expect(consoleLines.filter((l) => /Content Security Policy|Refused to/i.test(l))).toEqual([]);
  expect(failedRequests).toEqual([]);
});

test('a text label loads its font from the app, and the source view shows the same draft', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  await page.getByRole('button', { name: /^diagram.excalidraw/ }).click();
  const board = page.getByTestId('excalidraw-host');
  await expect(board.locator('canvas.interactive')).toBeVisible({ timeout: 30_000 });
  // The drawing font (Excalifont) is requested from the app's own /excalidraw-assets, never a CDN.
  await expect.poll(() => page.evaluate(() => [...document.fonts].some((f) => f.family.includes('Excalifont') && f.status === 'loaded')), { timeout: 15_000 }).toBe(true);
  expect(failedRequests.filter((u) => u.includes('excalidraw-assets'))).toEqual([]);
  expect(consoleLines.filter((l) => /Content Security Policy|Refused to/i.test(l))).toEqual([]);
  await page.getByRole('button', { name: 'Show source' }).click();
  await expect(page.getByTestId('editor-host')).toBeVisible();
  expect(readFileSync(join(ws, 'diagram.excalidraw'), 'utf8')).toContain('Hello Orbyte');
});

test('exporting the board as an image works under the strict CSP', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  await page.getByRole('button', { name: /^diagram.excalidraw/ }).click();
  const board = page.getByTestId('excalidraw-host');
  await expect(board.locator('canvas.interactive')).toBeVisible({ timeout: 30_000 });
  await board.getByTestId('main-menu-trigger').click();
  await page.getByTestId('image-export-button').dispatchEvent('click');
  const dialog = page.locator('.ImageExportModal');
  await expect(dialog).toBeVisible();
  // Excalidraw saves through the File System Access picker (a native dialog the test cannot answer), so the picker is replaced by one
  // that keeps the bytes. This still runs Excalidraw's real export path: font embedding, its worker, and the CSP in force.
  await page.evaluate(() => {
    const w = window as unknown as { __saved: Array<{ name: string; bytes: number[] }>; showSaveFilePicker: (o?: { suggestedName?: string }) => Promise<unknown> };
    w.__saved = [];
    w.showSaveFilePicker = async (o) => ({
      kind: 'file',
      name: o?.suggestedName ?? 'out',
      createWritable: async () => {
        const chunks: number[] = [];
        return {
          write: async (d: Blob | string) => void chunks.push(...new Uint8Array(typeof d === 'string' ? new TextEncoder().encode(d) : await (d as Blob).arrayBuffer())),
          close: async () => void w.__saved.push({ name: o?.suggestedName ?? 'out', bytes: chunks }),
        };
      },
    });
  });
  await dialog.getByRole('button', { name: 'Export to PNG' }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __saved: unknown[] }).__saved.length), { timeout: 20_000 }).toBe(1);
  await dialog.getByRole('button', { name: 'Export to SVG' }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __saved: unknown[] }).__saved.length), { timeout: 20_000 }).toBe(2);
  const saved = await page.evaluate(() => (window as unknown as { __saved: Array<{ name: string; bytes: number[] }> }).__saved.map((f) => ({ name: f.name, head: String.fromCharCode(...f.bytes.slice(0, 120)), size: f.bytes.length })));
  expect(saved[0]!.name).toMatch(/\.png$/);
  expect(saved[0]!.head.slice(1, 4)).toBe('PNG');
  expect(saved[0]!.size).toBeGreaterThan(500);
  expect(saved[1]!.name).toMatch(/\.svg$/);
  expect(saved[1]!.head).toContain('<svg');
  await page.waitForTimeout(1500);
  // Excalidraw's optional glyph subsetting compiles WebAssembly through `new Function`, which the strict CSP (no 'unsafe-eval') refuses.
  // It skips subsetting itself and the export still succeeds, so that one known line is allowed; anything else is a real CSP problem.
  const violations = consoleLines.filter((l) => /Content Security Policy|Refused to/i.test(l) && !l.startsWith('Skipped glyph subsetting'));
  expect(violations).toEqual([]);
  expect(failedRequests).toEqual([]);
});

// Remove this file's temp dirs (workspace, user data) after the app has closed.
test.afterAll(() => cleanupTempDirs());
