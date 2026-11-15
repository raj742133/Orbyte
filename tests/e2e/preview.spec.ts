// Phase 6 Live Preview, real built app and a real dev server: ownership-verified start, isolated window,
// captured diagnostics, blocked foreign requests, and a full process-tree stop.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';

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
  base = mkdtempSync(join(tmpdir(), 'orbyte-e2e-pv-'));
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

test('panel UI: tab strip and address bar drive the preview and show rejections', async () => {
  await boot(PORT + 6);
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');
  await page.getByRole('menubar').getByRole('menuitem', { name: 'View' }).click();
  await page.getByRole('menu', { name: 'View' }).getByRole('menuitem', { name: 'Preview' }).click();
  const panel = page.getByRole('region', { name: 'Dev server' });
  await panel.getByRole('button', { name: 'Start dev server' }).click();
  await expect(panel.getByTestId('preview-state')).toHaveText('Running', { timeout: 45_000 });

  const tabs = panel.getByRole('tab');
  const address = panel.getByLabel('Address');
  await expect(tabs).toHaveCount(1);
  await panel.getByRole('button', { name: 'New tab' }).click();
  await expect(tabs).toHaveCount(2);
  await expect(panel.getByRole('tab', { selected: true })).toHaveCount(1);
  await panel.getByRole('button', { name: 'Close tab' }).first().click();
  await expect(tabs).toHaveCount(1);
  await expect(panel.getByRole('button', { name: 'Close tab' })).toHaveCount(0);

  await address.fill('/docs');
  await address.press('Enter');
  await expect(address).toHaveValue(`http://127.0.0.1:${PORT + 6}/docs`);
  await address.fill('http://example.com/');
  await address.press('Enter');
  await expect(panel.getByRole('alert')).toContainText(`Only pages on http://127.0.0.1:${PORT + 6} can be opened`);
  await panel.getByRole('button', { name: 'Stop' }).click();
  await expect(panel.getByTestId('preview-state')).toHaveText('Not running');
});

test('find, zoom, per-tab error state, and open tabs restored after stop/start', async () => {
  await boot(PORT + 7);
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');
  await page.getByRole('menubar').getByRole('menuitem', { name: 'View' }).click();
  await page.getByRole('menu', { name: 'View' }).getByRole('menuitem', { name: 'Preview' }).click();
  const panel = page.getByRole('region', { name: 'Dev server' });
  await panel.getByRole('button', { name: 'Start dev server' }).click();
  await expect(panel.getByTestId('preview-state')).toHaveText('Running', { timeout: 45_000 });

  // Find in page: the fixture heading matches once.
  await panel.getByLabel('Find in page').fill('fixture');
  await expect(panel.getByTestId('preview-find-count')).toHaveText('1/1', { timeout: 10_000 });
  await panel.getByLabel('Find in page').press('Escape');
  await expect(panel.getByTestId('preview-find-count')).toHaveText('');

  // Zoom: steps of 10%, clamped by the main process, reset to 100%.
  await panel.getByRole('button', { name: 'Zoom in' }).click();
  await expect(panel.getByTestId('preview-zoom')).toHaveText('110%');
  await panel.getByRole('button', { name: 'Zoom out' }).click();
  await panel.getByRole('button', { name: 'Zoom out' }).click();
  await expect(panel.getByTestId('preview-zoom')).toHaveText('90%');
  await panel.getByRole('button', { name: 'Reset zoom' }).click();
  await expect(panel.getByTestId('preview-zoom')).toHaveText('100%');

  // A page whose load fails is flagged on its own tab only.
  await panel.getByRole('button', { name: 'New tab' }).click();
  await panel.getByLabel('Address').fill('/boom');
  await panel.getByLabel('Address').press('Enter');
  await expect(panel.getByRole('img', { name: /^Failed:/ })).toHaveCount(1, { timeout: 10_000 });
  await panel.getByLabel('Address').fill('/about');
  await panel.getByLabel('Address').press('Enter');
  await expect(panel.getByRole('img', { name: /^Failed:/ })).toHaveCount(0, { timeout: 10_000 });

  await expect(panel.getByRole('status', { name: 'Loading' })).toHaveCount(0, { timeout: 15_000 });
  // Stop and start again: both pages come back and the active one is the second.
  await panel.getByRole('button', { name: 'Stop' }).click();
  await expect(panel.getByTestId('preview-state')).toHaveText('Not running');
  await expect.poll(() => listening(PORT + 7), { timeout: 10_000 }).toBe(false);
  await panel.getByRole('button', { name: 'Start dev server' }).click();
  await expect(panel.getByTestId('preview-state')).toHaveText('Running', { timeout: 45_000 });
  await expect(panel.getByRole('tab')).toHaveCount(2);
  await expect(panel.getByLabel('Address')).toHaveValue(`http://127.0.0.1:${PORT + 7}/about`, { timeout: 10_000 });
  await panel.getByRole('button', { name: 'Stop' }).click();
  await expect(panel.getByTestId('preview-state')).toHaveText('Not running');
  await expect.poll(() => listening(PORT + 7), { timeout: 10_000 }).toBe(false);
});

test('screenshot, DevTools, and agent inspect tools return bounded untrusted output', async () => {
  await boot(PORT + 8);
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');
  await page.getByRole('menubar').getByRole('menuitem', { name: 'View' }).click();
  await page.getByRole('menu', { name: 'View' }).getByRole('menuitem', { name: 'Preview' }).click();
  const panel = page.getByRole('region', { name: 'Dev server' });
  await panel.getByRole('button', { name: 'Start dev server' }).click();
  await expect(panel.getByTestId('preview-state')).toHaveText('Running', { timeout: 45_000 });
  await expect(panel.getByRole('status', { name: 'Loading' })).toHaveCount(0, { timeout: 15_000 });

  const tools = panel.getByRole('group', { name: 'Inspect tools' });
  const out = panel.getByLabel('Inspect output');

  // Screenshot comes back as an inline image.
  await tools.getByRole('button', { name: 'Screenshot' }).click();
  await expect(panel.getByRole('img', { name: /^Preview screenshot \d+×\d+$/ })).toBeVisible({ timeout: 10_000 });

  // Read text, accessibility tree, console, network: all marked untrusted.
  await tools.getByLabel('Inspect action').selectOption('text');
  await tools.getByRole('button', { name: 'Run' }).click();
  await expect(out).toContainText('untrusted page content');
  await expect(out).toContainText('fixture');
  await tools.getByLabel('Inspect action').selectOption('ax');
  await tools.getByRole('button', { name: 'Run' }).click();
  await expect(out).toContainText('heading');
  await tools.getByLabel('Inspect action').selectOption('console');
  await tools.getByRole('button', { name: 'Run' }).click();
  await expect(out).toContainText('fixture-error');
  await tools.getByLabel('Inspect action').selectOption('network');
  await tools.getByRole('button', { name: 'Run' }).click();
  await expect(out).toContainText(`http://127.0.0.1:${PORT + 8}/`);

  // Type and click act on the page.
  await tools.getByLabel('Inspect action').selectOption('type');
  await tools.getByLabel('Selector').fill('#q');
  await tools.getByLabel('Text to type').fill('hello');
  await tools.getByRole('button', { name: 'Run' }).click();
  await expect(out).toContainText('typed 5 characters');
  await tools.getByLabel('Inspect action').selectOption('click');
  await tools.getByLabel('Selector').fill('#b');
  await tools.getByRole('button', { name: 'Run' }).click();
  await expect(out).toContainText('clicked <button>');
  await expect(panel.getByRole('tab', { name: '7' })).toBeVisible({ timeout: 10_000 });
  await tools.getByLabel('Selector').fill('#nope');
  await tools.getByRole('button', { name: 'Run' }).click();
  await expect(out).toContainText('no element matches');

  // DevTools opens and closes for the active tab.
  await tools.getByRole('button', { name: 'DevTools' }).click();
  await expect(tools.getByRole('button', { name: 'DevTools' })).toHaveAttribute('aria-pressed', 'true', { timeout: 10_000 });
  await tools.getByRole('button', { name: 'DevTools' }).click();
  await expect(tools.getByRole('button', { name: 'DevTools' })).toHaveAttribute('aria-pressed', 'false', { timeout: 10_000 });

  await panel.getByRole('button', { name: 'Stop' }).click();
  await expect(panel.getByTestId('preview-state')).toHaveText('Not running');
  await expect.poll(() => listening(PORT + 8), { timeout: 10_000 }).toBe(false);
});
