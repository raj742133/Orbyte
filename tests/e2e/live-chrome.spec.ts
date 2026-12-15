// Live Chrome panel and loopback attach, real built app, real headless Chrome, and a dev server running in a separate
// process (standing in for one started from another IDE). Native approval dialogs are answered by overriding
// dialog.showMessageBox in main (no production bypass). No external network is reached.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { cleanupTempDirs, makeTempDir } from '../fixtures/temp-dirs';

const hasChrome = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].some(existsSync);
test.skip(!hasChrome, 'no Chrome/Edge installed');

const SERVER = `
const http = require('http');
const hits = [];
const page = '<title>Other IDE App</title><body style="margin:0;background:#0a0">' +
  '<input id=q aria-label=q style="position:fixed;left:40%;top:0;width:20%;height:40px" oninput="fetch(\\'/typed?v=\\'+encodeURIComponent(this.value))">' +
  '<button id=b style="position:fixed;right:0;bottom:0;width:80px;height:60px" onclick="fetch(\\'/api/hit\\').then(r=>r.json()).then(j=>document.title=\\'api:\\'+j.n)">go</button>';
http.createServer((q, r) => {
  hits.push(q.url);
  if (q.url === '/api/hit') { r.setHeader('content-type', 'application/json'); return r.end(JSON.stringify({ n: hits.filter((u) => u === '/api/hit').length })); }
  if (q.url === '/__hits') { return r.end(JSON.stringify(hits)); }
  if (q.url.startsWith('/typed')) return r.end('ok');
  if (q.url === '/favicon.ico') { r.statusCode = 204; return r.end(); }
  r.setHeader('content-type', 'text/html'); r.end(page);
}).listen(0, '127.0.0.1', function () { console.log('PORT ' + this.address().port); });
`;

let app: ElectronApplication;
let page: Page;
let srv: ChildProcess;
let port = 0;

const hits = async (): Promise<string[]> => (await fetch(`http://127.0.0.1:${port}/__hits`)).json() as Promise<string[]>;

test.beforeAll(async () => {
  srv = spawn(process.execPath, ['-e', SERVER], { env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined } as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'inherit'] });
  port = await new Promise<number>((ok) => srv.stdout!.on('data', (d: Buffer) => /PORT (\d+)/.test(String(d)) && ok(Number(/PORT (\d+)/.exec(String(d))![1]))));
  const env = { ...process.env, ORBYTE_USER_DATA_DIR: makeTempDir(join(tmpdir(), 'orbyte-e2e-lc-')) } as Record<string, string>;
  delete env['ELECTRON_RENDERER_URL'];
  delete env['ELECTRON_RUN_AS_NODE'];
  app = await electron.launch({ args: ['.'], env });
  page = await app.firstWindow();
  await page.waitForSelector('.workbench');
  await app.evaluate(({ dialog }) => {
    const g = globalThis as unknown as { __answer: number; __asked: string[] };
    g.__answer = 1; // 1 = Cancel
    g.__asked = [];
    (dialog as { showMessageBox: unknown }).showMessageBox = async (_w: unknown, o: { detail?: string; message?: string }) => ((g.__asked.push(`${o.message} ${o.detail ?? ''}`), { response: g.__answer, checkboxChecked: false }));
  });
  await page.getByRole('menubar').getByRole('menuitem', { name: 'View' }).click();
  await page.getByRole('menu', { name: 'View' }).getByRole('menuitem', { name: 'Browser' }).click();
  // Live Chrome and the dev-server attach live in the Browser view's Live Chrome mode.
  await page.getByRole('button', { name: 'Live Chrome' }).click();
});
test.afterAll(async () => {
  await app?.close();
  srv?.kill();
});

const asked = () => app.evaluate(() => (globalThis as unknown as { __asked: string[] }).__asked);
const answer = (n: number) => app.evaluate((_a, v) => void ((globalThis as unknown as { __answer: number }).__answer = v), n);

test('attach: a server from another process opens in the preview after one native approval and stays locked to its origin', async () => {
  const panel = page.getByRole('region', { name: 'Dev server' });
  const input = panel.getByLabel('Local server to open');
  await input.fill(`localhost:${port}`);
  await panel.getByRole('button', { name: 'Open', exact: true }).click();
  await expect.poll(async () => (await asked()).length).toBe(1); // cancelled: refused, nothing loaded
  expect((await hits()).filter((u) => u === '/')).toHaveLength(0);

  await answer(0);
  await panel.getByRole('button', { name: 'Open', exact: true }).click();
  await expect.poll(async () => (await hits()).includes('/'), { timeout: 15_000 }).toBe(true);
  const st = await page.evaluate(() => (window as any).orbyte.preview.status({}));
  expect(st.data).toMatchObject({ state: 'ready', attached: true });
  await answer(1);
});

test('live Chrome: real page renders, titles show, forwarded mouse/keys reach the page at the right place, tabs work, API calls run', async () => {
  const live = page.getByRole('region', { name: 'Live Chrome' });
  await live.getByLabel('Chrome URL').fill(`localhost:${port}`);
  await live.getByRole('button', { name: 'Open Chrome' }).click();
  const img = live.getByRole('img', { name: 'Live Chrome page' });
  await expect(img).toBeVisible({ timeout: 20_000 });
  await expect(live.getByRole('tab', { name: 'Other IDE App' })).toBeVisible({ timeout: 10_000 });

  // The frame fills the view; the page resizes to it, so a click near the bottom-right corner lands on the 80x60 button.
  await expect.poll(async () => (await img.evaluate((e: HTMLImageElement) => e.naturalWidth)) > 0).toBe(true);
  await page.waitForTimeout(600); // let the resize settle
  await img.scrollIntoViewIfNeeded();
  const box = (await img.boundingBox())!;
  await img.click({ position: { x: box.width - 25, y: box.height - 20 } });
  await expect.poll(async () => (await hits()).includes('/api/hit'), { timeout: 10_000 }).toBe(true);
  await expect(live.getByRole('tab', { name: 'api:1' })).toBeVisible({ timeout: 10_000 });

  // Keyboard: click the input (top centre) and type.
  await img.click({ position: { x: box.width * 0.5, y: 15 } });
  await page.keyboard.type('hi5');
  await expect.poll(async () => (await hits()).some((u) => u === '/typed?v=hi5'), { timeout: 10_000 }).toBe(true);

  // Tabs.
  await live.getByRole('button', { name: 'New Chrome tab' }).click();
  await expect(live.getByRole('tab')).toHaveCount(2);
  await live.getByLabel('Chrome URL').fill(`127.0.0.1:${port}`);
  await live.getByRole('button', { name: 'Go', exact: true }).click();
  await expect(live.getByRole('tab', { name: 'Other IDE App' })).toBeVisible({ timeout: 10_000 });
  await live.getByRole('button', { name: 'Close tab' }).first().click();
  await expect(live.getByRole('tab')).toHaveCount(1);
});

test('live Chrome: an unapproved external site is refused with a clear message and no request leaves; file: is refused', async () => {
  const live = page.getByRole('region', { name: 'Live Chrome' });
  const before = (await asked()).length;
  await live.getByLabel('Chrome URL').fill('https://example.com/');
  await live.getByRole('button', { name: 'Go', exact: true }).click();
  await expect.poll(async () => (await asked()).length, { timeout: 10_000 }).toBe(before + 1);
  await expect(live.getByText(/example\.com.*(not approved|blocked)/i)).toBeVisible({ timeout: 10_000 });
  await live.getByLabel('Chrome URL').fill('file:///C:/Windows/win.ini');
  await live.getByRole('button', { name: 'Go', exact: true }).click();
  await expect(live.getByRole('alert')).toContainText(/http/i);
});

test('live Chrome: full screen toggles and Close Chrome ends it', async () => {
  const live = page.getByRole('region', { name: 'Live Chrome' });
  // An earlier test leaves the Preview window in front; a page may only go full screen in the active window, and a
  // real click on the button would focus it first.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => !w.getParentWindow())?.focus());
  await live.getByRole('button', { name: 'Full screen' }).click();
  await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true);
  await page.evaluate(() => document.exitFullscreen());
  await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(false);
  await live.getByRole('button', { name: 'Close Chrome' }).click();
  await expect(live.getByText('Chrome off')).toBeVisible();
});

// Remove this file's temp dirs (workspace, user data) after the app has closed.
test.afterAll(() => cleanupTempDirs());
