// Headless Chrome page reader, real built app. Loopback pages need no approval; any other origin needs the native main-process
// dialog (answered here by overriding dialog.showMessageBox in main, like the secrets test; no production bypass). No external network.
import http from 'node:http';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';

const hasChrome = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].some(existsSync);
let app: ElectronApplication;
let page: Page;
let srv: http.Server;
let port = 0;
let dialogs = 0;

test.beforeAll(async () => {
  srv = http.createServer((_q, r) => (r.setHeader('content-type', 'text/html'), r.end('<title>Fixture T</title><body><h1>hello headless</h1>')));
  await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok));
  port = (srv.address() as { port: number }).port;
  const env = { ...process.env, ORBYTE_USER_DATA_DIR: mkdtempSync(join(tmpdir(), 'orbyte-e2e-br-')) } as Record<string, string>;
  delete env['ELECTRON_RENDERER_URL'];
  delete env['ELECTRON_RUN_AS_NODE'];
  app = await electron.launch({ args: ['.'], env });
  page = await app.firstWindow();
  await page.waitForSelector('.workbench');
  await app.evaluate(({ dialog }) => {
    const g = globalThis as unknown as { __dialogs: number };
    g.__dialogs = 0;
    (dialog as { showMessageBox: unknown }).showMessageBox = async () => ((g.__dialogs += 1), { response: 1, checkboxChecked: false });
  });
});
test.afterAll(async () => {
  await app?.close();
  srv?.close();
});
const read = (url: string) => page.evaluate((u) => (window as any).orbyte.browser.read({ url: u }), url);
const asked = () => app.evaluate(() => (globalThis as unknown as { __dialogs: number }).__dialogs);

test('rejects non-http(s) URLs and URLs with credentials, with no dialog', async () => {
  expect(await read('file:///c:/windows/win.ini')).toMatchObject({ ok: false });
  expect(await read('https://user:pw@example.com/')).toMatchObject({ ok: false });
  expect(await asked()).toBe(0);
});

test('a non-loopback origin needs the native approval; cancelling refuses it before any network or Chrome launch', async () => {
  const r = await read('https://example.com/');
  expect(r).toMatchObject({ ok: false, code: 'PERMISSION_DENIED' });
  expect(await asked()).toBe(1);
});

test.skip(!hasChrome, 'no Chrome/Edge installed');
test('a loopback page is read through headless Chrome without a dialog, and the panel shows it as plain text', async () => {
  const r = await read(`http://127.0.0.1:${port}/`);
  expect(r).toMatchObject({ ok: true, data: { title: 'Fixture T', truncated: false } });
  expect(r.data.text).toContain('hello headless');
  expect(await asked()).toBe(1);

  await page.getByRole('menubar').getByRole('menuitem', { name: 'View' }).click();
  await page.getByRole('menu', { name: 'View' }).getByRole('menuitem', { name: 'Preview' }).click();
  const panel = page.getByRole('region', { name: 'Dev server' });
  await panel.getByLabel('Page to read in headless Chrome').fill(`http://127.0.0.1:${port}/`);
  await panel.getByRole('button', { name: 'Read', exact: true }).click();
  await expect(panel.getByTestId('browser-page-text')).toContainText('hello headless', { timeout: 30_000 });
});
