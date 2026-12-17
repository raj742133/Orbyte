// Phase 6 Live Preview, real built app and a real dev server: ownership-verified start, isolated window,
// captured diagnostics, blocked foreign requests, and a full process-tree stop.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { cleanupTempDirs, makeTempDir } from '../fixtures/temp-dirs';

const PORT = 47311;
let base = '';
let ws = '';
let app: ElectronApplication;
let page: Page;

const listening = (port: number) =>
  new Promise<boolean>((resolve) => {
    const s = createConnection({ host: '127.0.0.1', port });
    s.once('connect', () => (s.destroy(), resolve(true)));
    s.once('error', () => resolve(false));
  });

async function boot(port: number) {
  base = makeTempDir(join(tmpdir(), 'orbyte-e2e-pv-'));
  ws = join(base, 'fixture');
  mkdirSync(ws, { recursive: true });
  writeFileSync(
    join(ws, 'server.js'),
    [
      "const http = require('http');",
      "require('fs').existsSync('die') && process.exit(1);",
      "setInterval(() => require('fs').existsSync('die') && process.exit(1), 200);",
      "http.createServer((req, res) => {",
      "  if (req.url === '/boom') return req.destroy();",
      "  res.setHeader('content-type', 'text/html');",
      "  res.end('<h1>fixture</h1><input id=q aria-label=Query><button id=b onclick=document.title=7>go</button><script>console.error(\"fixture-error\")</script><img src=\"http://example.invalid/x.png\">');",
      `}).listen(${port}, '127.0.0.1', () => console.log('Local: http://127.0.0.1:${port}/'));`,
    ].join('\n'),
  );
  writeFileSync(join(ws, 'package.json'), JSON.stringify({ name: 'fixture', scripts: { dev: 'node server.js' } }));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: ws });
  const env = { ...process.env, ORBYTE_USER_DATA_DIR: join(base, 'userdata'), ORBYTE_E2E_WORKSPACE: ws } as Record<string, string>;
  delete env['ELECTRON_RENDERER_URL'];
  delete env['ELECTRON_RUN_AS_NODE'];
  app = await electron.launch({ args: ['.'], env });
  page = await app.firstWindow();
  await page.waitForSelector('.workbench');
}
test.afterEach(async () => {
  await app?.close();
});

test('starts the dev server, isolates the page, captures diagnostics, and stop frees the port', async () => {
  await boot(PORT);
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');
  const call = (ch: 'start' | 'stop' | 'status') => page.evaluate((c) => (window as unknown as { orbyte: { preview: Record<string, (a: object) => Promise<{ ok: boolean; data: any }>> } }).orbyte.preview[c]!({}), ch);

  expect((await call('start')).data.state).toBe('starting');
  await expect.poll(async () => (await call('status')).data.state, { timeout: 45_000 }).toBe('ready');
  const ready = (await call('status')).data;
  expect(ready.origin).toBe(`http://127.0.0.1:${PORT}`);
  expect(ready.warnings).toEqual([]);

  // The page ran in its own window with no Node access, and its console error was captured.
  await expect.poll(async () => (await call('status')).data.diagnostics.map((d: { kind: string; text: string }) => `${d.kind}:${d.text}`).join('\n')).toContain('error:fixture-error');
  const diag = (await call('status')).data.diagnostics.map((d: { kind: string; text: string }) => `${d.kind}:${d.text}`).join('\n');
  expect(diag).toContain('server:Local: http://127.0.0.1');
  expect(diag).toContain('blocked:Blocked request to http://example.invalid/x.png');
  const titles = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.title));
  expect(titles).toContain('Orbyte Preview');
  const isolation = await app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows().find((x) => x.title === 'Orbyte Preview')!;
    const v = w.contentView.children[0] as unknown as { webContents: { executeJavaScript(s: string): Promise<string> } };
    return v.webContents.executeJavaScript('typeof require + "," + typeof process + "," + typeof window.orbyte');
  });
  expect(isolation).toBe('undefined,undefined,undefined');

  await call('stop');
  expect((await call('status')).data.state).toBe('idle');
  await expect.poll(() => listening(PORT), { timeout: 10_000 }).toBe(false);
});

const api = (ch: 'start' | 'stop' | 'status') => page.evaluate((c) => (window as unknown as { orbyte: { preview: Record<string, (a: object) => Promise<{ ok: boolean; data: any }>> } }).orbyte.preview[c]!({}), ch);

test('closing the preview window stops the dev server and frees the port', async () => {
  await boot(PORT + 1);
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');
  await api('start');
  await expect.poll(async () => (await api('status')).data.state, { timeout: 45_000 }).toBe('ready');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((x) => x.title === 'Orbyte Preview')!.close());
  await expect.poll(async () => (await api('status')).data.state, { timeout: 15_000 }).toBe('idle');
  await expect.poll(() => listening(PORT + 1), { timeout: 10_000 }).toBe(false);
});

test('a dev server that dies while the preview is open reports failure, closes the window and frees the port', async () => {
  await boot(PORT + 2);
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');
  await api('start');
  await expect.poll(async () => (await api('status')).data.state, { timeout: 45_000 }).toBe('ready');
  writeFileSync(join(ws, 'die'), '');
  await expect.poll(async () => (await api('status')).data.state, { timeout: 15_000 }).toBe('failed');
  expect((await api('status')).data.message).toContain('while the preview was open');
  const titles = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.title));
  expect(titles).not.toContain('Orbyte Preview');
  await expect.poll(() => listening(PORT + 2), { timeout: 10_000 }).toBe(false);
});

test('a dev server that cannot bind its port (foreign listener) fails cleanly with no preview window', async () => {
  await boot(PORT + 3);
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');
  // A foreign listener owns the port; the fixture server fails to bind and exits.
  const { createServer } = await import('node:net');
  const foreign = createServer().listen(PORT + 3, '127.0.0.1');
  await new Promise((r) => foreign.once('listening', r));
  try {
    await api('start');
    await expect.poll(async () => (await api('status')).data.state, { timeout: 45_000 }).toBe('failed');
    expect((await api('status')).data.state).toBe('failed');
    const titles = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.title));
    expect(titles).not.toContain('Orbyte Preview');
  } finally {
    foreign.close();
  }
});

test('tabs and address bar: several pages of the same origin, capped, foreign addresses rejected', async () => {
  await boot(PORT + 4);
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');
  type R = { ok: boolean; message?: string; data: { origin: string; tabs: { id: number; url: string }[]; activeTab: number | null } };
  const pv = (ch: 'tab' | 'go', arg: object) =>
    page.evaluate(([c, a]) => (window as unknown as { orbyte: { preview: Record<string, (a: object) => Promise<R>> } }).orbyte.preview[c as string]!(a as object), [ch, arg] as const);
  await api('start');
  await expect.poll(async () => (await api('status')).data.state, { timeout: 45_000 }).toBe('ready');
  const status = async () => (await api('status')).data as R['data'];
  expect((await status()).tabs).toHaveLength(1);

  // Address bar: a path on the verified origin loads in the active tab; foreign targets are rejected.
  expect((await pv('go', { url: '/about' })).ok).toBe(true);
  await expect.poll(async () => (await status()).tabs[0]!.url).toBe(`http://127.0.0.1:${PORT + 4}/about`);
  for (const url of ['http://example.com/', `http://127.0.0.1:${PORT + 5}/`, 'file:///C:/Windows/win.ini', 'javascript:alert(1)']) {
    const r = await pv('go', { url });
    expect(r.ok).toBe(false);
    expect(r.message).toBeTruthy();
  }
  expect((await status()).tabs[0]!.url).toBe(`http://127.0.0.1:${PORT + 4}/about`);

  // Tabs: open, select, close; cap at 8; last tab cannot be closed.
  expect((await pv('tab', { action: 'new' })).data.tabs).toHaveLength(2);
  const s2 = await status();
  expect(s2.activeTab).toBe(s2.tabs[1]!.id);
  expect((await pv('tab', { action: 'select', id: s2.tabs[0]!.id })).data.activeTab).toBe(s2.tabs[0]!.id);
  for (let i = 0; i < 6; i++) expect((await pv('tab', { action: 'new' })).ok).toBe(true);
  expect((await pv('tab', { action: 'new' })).ok).toBe(false);
  for (const t of (await status()).tabs.slice(1)) expect((await pv('tab', { action: 'close', id: t.id })).ok).toBe(true);
  const last = await status();
  expect(last.tabs).toHaveLength(1);
  expect((await pv('tab', { action: 'close', id: last.tabs[0]!.id })).ok).toBe(false);
  expect((await pv('tab', { action: 'select', id: 9999 })).ok).toBe(false);

  await api('stop');
});

// The Preview view (its tab strip, address bar, find and zoom) was removed from the UI; the built-in Browser covers it.
// The dev-server IPC above stays, so these checks drive it directly.

test('DevTools open docked under the page in the preview window and close again', async () => {
  await boot(PORT + 5);
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');
  const devtools = (action: 'open' | 'close') => page.evaluate((a) => (window as unknown as { orbyte: { preview: { devtools(x: object): Promise<{ ok: boolean; data: any }> } } }).orbyte.preview.devtools({ action: a }), action);
  await api('start');
  await expect.poll(async () => (await api('status')).data.state, { timeout: 45_000 }).toBe('ready');
  const pageUrl = `http://127.0.0.1:${PORT + 5}/`;
  /** The preview window's views: the page and (when docked) DevTools, with their heights and titles. */
  const views = () =>
    app.evaluate(async ({ BrowserWindow }, pageUrl) => {
      const w = BrowserWindow.getAllWindows().find((x) => x.title === 'Orbyte Preview')!;
      const kids = w.contentView.children as unknown as Array<{ getBounds(): { height: number }; webContents: { getURL(): string; executeJavaScript(s: string): Promise<string> } }>;
      const all = await Promise.all(kids.map(async (k) => ({ page: k.webContents.getURL() === pageUrl, h: k.getBounds().height, title: await k.webContents.executeJavaScript('document.title').catch(() => '') })));
      return { count: all.length, page: all.find((v) => v.page), tools: all.find((v) => !v.page) };
    }, pageUrl);
  await devtools('open');
  await expect.poll(async () => (await api('status')).data.devtools, { timeout: 15_000 }).toBe(true);
  // The page on top, DevTools under it, connected to the page (their title names it).
  await expect.poll(async () => (await views()).count, { timeout: 15_000 }).toBe(2);
  await expect.poll(async () => (await views()).tools?.title ?? '', { timeout: 30_000 }).toContain('DevTools');
  const open = await views();
  expect(open.tools!.h).toBeGreaterThan(100);
  expect(open.page!.h).toBeLessThan(open.tools!.h * 2);
  // Closed: the page fills the window again.
  await devtools('close');
  await expect.poll(async () => (await api('status')).data.devtools, { timeout: 10_000 }).toBe(false);
  await expect.poll(async () => (await views()).count, { timeout: 10_000 }).toBe(1);
  await api('stop');
});

// Remove this file's temp dirs (workspace, user data) after the app has closed.
test.afterAll(() => cleanupTempDirs());

test('Point and fix: the element clicked in the preview comes back, and its fix request lands in the Assistant', async () => {
  test.setTimeout(180_000);
  await boot(PORT + 7);
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');
  const call = (ch: string, a: object = {}) => page.evaluate(([c, x]) => (window as unknown as { orbyte: { preview: Record<string, (a: object) => Promise<{ ok: boolean; data: any; message?: string }>> } }).orbyte.preview[c as string]!(x as object), [ch, a] as const);
  await call('start');
  await expect.poll(async () => (await call('status')).data.state, { timeout: 45_000 }).toBe('ready');
  const clickInPreview = () =>
    app.evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows().find((x) => x.title === 'Orbyte Preview')!;
      const v = w.contentView.children[0] as unknown as { webContents: { executeJavaScript(s: string): Promise<string> } };
      return v.webContents.executeJavaScript("(() => { const b = document.getElementById('b'); b.dispatchEvent(new MouseEvent('mousemove', { bubbles: true })); b.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); return document.title; })()");
    });
  // API: pick waits for the click; the page's own onclick does not run (the picker swallows it).
  const picked = call('inspect', { action: 'pick' });
  await page.waitForTimeout(800);
  expect(await clickInPreview()).not.toBe('7');
  const r = await picked;
  expect(r.ok, r.message).toBe(true);
  expect(r.data.content).toContain('button#b');
  expect(r.data.content).toContain('"text":"go"');
  // UI: Browser > Live Chrome > Point and fix, then the request is sent to the Assistant's composer.
  await page.getByRole('button', { name: 'Go to Browser' }).click();
  await page.getByRole('button', { name: 'Live Chrome' }).click();
  await page.getByRole('button', { name: 'Point and fix' }).click();
  await page.waitForTimeout(800);
  await clickInPreview();
  const form = page.getByRole('form', { name: 'Fix this element' });
  await expect(form).toContainText('button#b');
  await form.getByLabel('What should change').fill('make this button blue');
  let sent = '';
  await page.exposeFunction('__sawPrompt', (t: string) => (sent = t));
  await page.evaluate(() => window.addEventListener('orbyte:insert-prompt', (e) => (window as unknown as { __sawPrompt(t: string): void }).__sawPrompt((e as CustomEvent<{ text: string }>).detail.text)));
  await form.getByRole('button', { name: 'Ask the agent to fix' }).click();
  await expect.poll(() => sent).toContain('make this button blue');
  expect(sent).toContain('selector: button#b');
  await call('stop');
});

