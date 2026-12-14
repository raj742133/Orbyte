// Manual: real claude CLI with the built-in browser testing tools (Playwright MCP + Chrome DevTools MCP).
// A chat (propose-mode) turn asks to test a local page; the reply must report text that only appears after a click and
// the page's console error, and the screenshot must show up through proof:shots.
// Run after `npm run build`: npx tsx tests/e2e/real-test-tools.manual.ts
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron } from '@playwright/test';
import { makeTempDir } from '../fixtures/temp-dirs';

const PAGE = `<!doctype html><title>Orbyte test page</title><h1>Checkout</h1>
<button id="load">Load</button><p id="out">waiting</p>
<script>console.error('boom-7: price service missing');
document.getElementById('load').onclick = () => { document.getElementById('out').textContent = 'LOADED-42'; };</script>`;

(async () => {
  const server = http.createServer((_q, r) => {
    r.writeHead(200, { 'content-type': 'text/html' });
    r.end(PAGE);
  });
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
  const port = (server.address() as { port: number }).port;
  const base = makeTempDir(join(tmpdir(), 'orbyte-real-tt-'));
  const ws = join(base, 'fixture');
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, 'README.md'), '# Shop\n');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: ws });
  const env = { ...process.env, ORBYTE_USER_DATA_DIR: join(base, 'userdata'), ORBYTE_E2E_WORKSPACE: ws } as Record<string, string>;
  delete env['ELECTRON_RENDERER_URL'];
  delete env['ELECTRON_RUN_AS_NODE'];
  const app = await electron.launch({ args: ['.'], env });
  const page = await app.firstWindow();
  await page.waitForSelector('.workbench');
  await page.getByRole('button', { name: 'Open folder' }).click();
  await page.waitForSelector('.explorer-root');
  await page.evaluate(() => (window as any).orbyte.providers.add({ label: 'Claude Code', kind: 'claude-code', target: JSON.stringify({ command: 'claude', loginTermsAcknowledged: true, model: 'sonnet' }) }));
  await page.reload();
  await page.waitForSelector('.workbench');
  // Open folders are restored after a reload; open it again only if it was not.
  if (!(await page.locator('.explorer-root').count())) await page.getByRole('button', { name: 'Open folder' }).click({ timeout: 5000 }).catch(() => undefined);
  await page.getByRole('button', { name: 'Go to Assistant' }).click();
  await page.locator('#asst-prompt').fill(`Test the page at http://127.0.0.1:${port}/ in the browser: click the Load button, take a screenshot, then tell me the exact text shown under the button and any console errors. Answer briefly.`);
  await page.locator('#asst-prompt').press('Enter');
  const t0 = Date.now();
  await page.waitForSelector('.task-status[data-status="completed"], .task-status[data-status="failed"]', { timeout: 400000 });
  const chat = await page.locator('.asst-chat').innerText();
  console.log(`turn finished in ${Math.round((Date.now() - t0) / 1000)}s`);
  console.log(chat.slice(-1500));
  const loaded = /LOADED-42/.test(chat);
  const consoleErr = /boom-7/.test(chat);
  const shots = await page.evaluate(() => (window as any).orbyte.proof.shots({ limit: 12 }));
  const n = shots.ok ? shots.data.length : -1;
  console.log(`clicked text reported: ${loaded}; console error reported: ${consoleErr}; proof screenshots: ${n}`);
  await app.close();
  server.close();
  if (!loaded || !consoleErr) process.exit(1);
})().catch((e) => {
  console.error('FAIL', e);
  process.exit(1);
});
