// Browser tab in the built app: a normal browser for the user's own use. Uses a local http server (no real site is contacted).
// Checks that a page loads in its own tab view, is isolated from Node, looks like Chrome, popups become tabs, downloads and non-web
// addresses are refused, and the native view steps aside for a dialog (it would otherwise paint over it).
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

test.beforeEach(async () => {
  server = createServer((req, res) => {
    if (req.url === '/file') {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="x.bin"' });
      res.end('bytes');
    } else if (req.url === '/second') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<title>Second page</title><p>two</p>');
    } else {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<title>Orbyte Browser Test</title><h1>hello from the browser tab</h1>');
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const base = makeTempDir(join(tmpdir(), 'orbyte-e2e-browser-'));
  const ws = join(base, 'fixture');
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, 'readme.txt'), 'hello');
  const env = { ...process.env, ORBYTE_USER_DATA_DIR: join(base, 'userdata'), ORBYTE_E2E_WORKSPACE: ws } as Record<string, string>;
  delete env['ELECTRON_RENDERER_URL'];
  delete env['ELECTRON_RUN_AS_NODE'];
  app = await electron.launch({ args: ['.'], env });
  page = await app.firstWindow();
  await page.waitForSelector('.workbench');
});
test.afterEach(async () => {
  await app?.close();
  await new Promise((r) => server.close(r));
});

type Probe = { url: string; visible: boolean; bounds: { width: number; height: number }; ua: string; iso: string };
/** Every native page view in the window, as the main process sees it. */
const views = () =>
  app.evaluate(async ({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0]!;
    const out: Array<{ url: string; visible: boolean; bounds: { width: number; height: number }; ua: string; iso: string }> = [];
    for (const c of w.contentView.children as unknown as Array<{ getVisible(): boolean; getBounds(): { width: number; height: number }; webContents: { getURL(): string; executeJavaScript(s: string): Promise<string> } }>) {
      const url = c.webContents.getURL();
      if (!url.startsWith('http')) continue;
      out.push({ url, visible: c.getVisible(), bounds: c.getBounds(), ua: await c.webContents.executeJavaScript('navigator.userAgent'), iso: await c.webContents.executeJavaScript('typeof require + "," + typeof process + "," + typeof window.orbyte') });
    }
    return out;
  }) as Promise<Probe[]>;

test('Browser tab loads pages, isolates them, turns popups into tabs, blocks downloads and steps aside for dialogs', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  await page.getByRole('button', { name: 'Go to Browser' }).click();
  await expect(page.getByText('A normal browser for your own use')).toBeVisible();

  const address = page.getByLabel('Browser address or search');
  await address.fill('javascript:alert(1)');
  await address.press('Enter');
  await expect(page.locator('.browser-notice')).toContainText('Only http and https');
  expect(await views()).toEqual([]);

  await address.fill(origin.replace('http://', ''));
  await address.press('Enter');
  await expect(page.getByRole('tab', { name: 'Orbyte Browser Test' })).toBeVisible({ timeout: 15_000 });
  await expect.poll(async () => (await views())[0]?.visible, { timeout: 10_000 }).toBe(true);
  const [v] = await views();
  expect(v!.bounds.width).toBeGreaterThan(200);
  expect(v!.bounds.height).toBeGreaterThan(150);
  expect(v!.iso).toBe('undefined,undefined,undefined'); // no Node, no app bridge
  expect(v!.ua).toContain('Chrome/');
  expect(v!.ua).not.toMatch(/Electron|Orbyte/);

  // A dialog must not be covered by the page: the view hides while it is open and returns after.
  await page.getByRole('button', { name: 'Settings' }).click();
  await expect.poll(async () => (await views())[0]?.visible).toBe(false);
  await page.keyboard.press('Escape');
  await expect.poll(async () => (await views())[0]?.visible, { timeout: 10_000 }).toBe(true);

  // The on-screen pointer would be painted under the page: while its ring/arrow is over the page the view steps aside,
  // and it comes back when the ~3 s ring is gone. A probe chat row is placed over the page so the ring lands there.
  await page.evaluate(() => {
    const host = [...document.querySelectorAll('.browser-stage')].find((e) => e.getBoundingClientRect().width > 1)!;
    const r = host.getBoundingClientRect();
    const probe = document.createElement('div');
    probe.dataset['point'] = 'session-row';
    probe.dataset['task'] = 'pointer-probe';
    probe.style.cssText = `position:fixed;left:${r.left + r.width / 2}px;top:${r.top + r.height / 2}px;width:60px;height:24px;pointer-events:none`;
    document.body.appendChild(probe);
    window.dispatchEvent(new CustomEvent('orbyte:point', { detail: { target: 'session:pointer-probe' } }));
  });
  await expect(page.getByTestId('pointer')).toBeVisible();
  await expect.poll(async () => (await views())[0]?.visible).toBe(false);
  await expect(page.getByTestId('pointer')).toBeHidden({ timeout: 6_000 });
  await expect.poll(async () => (await views())[0]?.visible, { timeout: 10_000 }).toBe(true);

  // window.open becomes a new tab.
  await app.evaluate(({ BrowserWindow }, url) => {
    const c = (BrowserWindow.getAllWindows()[0]!.contentView.children as unknown as Array<{ webContents: { getURL(): string; executeJavaScript(s: string, g: boolean): Promise<unknown> } }>).find((x) => x.webContents.getURL().startsWith('http'))!;
    void c.webContents.executeJavaScript(`window.open(${JSON.stringify(url + '/second')})`, true);
  }, origin);
  await expect(page.getByRole('tab', { name: 'Second page' })).toBeVisible({ timeout: 15_000 });

  // Downloads are refused with a notice.
  await app.evaluate(({ BrowserWindow }) => {
    const kids = BrowserWindow.getAllWindows()[0]!.contentView.children as unknown as Array<{ getVisible(): boolean; webContents: { executeJavaScript(s: string, g: boolean): Promise<unknown> } }>;
    void kids.find((k) => k.getVisible())!.webContents.executeJavaScript('location.href = "/file"', true);
  });
  await expect(page.locator('.browser-notice')).toContainText('Downloads are blocked', { timeout: 10_000 });
});

/** Presses a key inside the page whose address starts with `prefix`, as the user would (the page has focus). */
const pressInPage = (prefix: string, keyCode: string, modifiers: string[]) =>
  app.evaluate(({ BrowserWindow }, [p, k, m]) => {
    const c = (BrowserWindow.getAllWindows()[0]!.contentView.children as unknown as Array<{ webContents: { getURL(): string; focus(): void; sendInputEvent(e: object): void } }>).find((x) => x.webContents.getURL().startsWith(p as string))!;
    c.webContents.focus();
    c.webContents.sendInputEvent({ type: 'keyDown', keyCode: k, modifiers: m });
    c.webContents.sendInputEvent({ type: 'keyUp', keyCode: k, modifiers: m });
  }, [prefix, keyCode, modifiers] as const);
const tabs = () =>
  page.evaluate(async () => {
    const r = await (window as unknown as { orbyte: { web: { state(a: object): Promise<{ ok: boolean; data?: { tabs: Array<{ url: string }> }; message?: string }> } } }).orbyte.web.state({});
    return r.ok ? r.data!.tabs.map((t) => t.url) : [String(r.message)];
  });

test('browser shortcuts work while the page has focus', async () => {
  await page.getByRole('button', { name: 'Open folder' }).click();
  await page.getByRole('button', { name: 'Go to Browser' }).click();
  const address = page.getByLabel('Browser address or search');
  await address.fill(origin.replace('http://', ''));
  await address.press('Enter');
  await expect(page.getByRole('tab', { name: 'Orbyte Browser Test' })).toBeVisible({ timeout: 15_000 });
  await expect.poll(async () => (await views())[0]?.visible, { timeout: 10_000 }).toBe(true);
  // Ctrl+L: back to the address bar.
  await pressInPage(origin, 'L', ['control']);
  await expect(address).toBeFocused({ timeout: 10_000 });
  // Ctrl+T: a new tab.
  await pressInPage(origin, 'T', ['control']);
  await expect.poll(tabs, { timeout: 10_000 }).toEqual([origin + '/', 'about:blank']);
  // Ctrl+W in the first page closes it.
  await page.getByRole('tab', { name: 'Orbyte Browser Test' }).click();
  await expect.poll(async () => (await views())[0]?.visible, { timeout: 10_000 }).toBe(true);
  await pressInPage(origin, 'W', ['control']);
  await expect.poll(tabs, { timeout: 10_000 }).toEqual(['about:blank']);
});

// Remove this file's temp dirs (workspace, user data) after the app has closed.
test.afterAll(() => cleanupTempDirs());
