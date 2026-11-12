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
      "  res.setHeader('content-type', 'text/html');",
      "  res.end('<h1>fixture</h1><script>console.error(\"fixture-error\")</script><img src=\"http://example.invalid/x.png\">');",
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
