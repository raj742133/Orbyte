// Manual (real network, no credentials): a sign-in popup to the real accounts.google.com from the built-in browser.
// A local 127.0.0.1 page opens window.open('https://accounts.google.com/', 'signin', 'width=500,height=600'). Checks the
// popup is its own small child window, really loads Google, whether it is linked to its opener (Google's COOP may cut the
// link, which is the browser's rule, not Orbyte's), has no Node or app bridge, can be closed by the opener's handle (and
// by itself), and that the opener tab survives. Stops at the Google page: nothing is typed into it.
// Run after `npm run build`: npx tsx tests/e2e/real-google-popup.manual.ts [shots dir]
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron } from '@playwright/test';
import { cleanupTempDirs, makeTempDir } from '../fixtures/temp-dirs';

const shots = process.argv[2] ?? tmpdir();
mkdirSync(shots, { recursive: true });
const t0 = Date.now();
const log = (...a: unknown[]) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);
let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  if (!ok) failures++;
  log(ok ? 'PASS' : 'FAIL', name, detail);
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(
      '<title>Opener</title><button id="go">Sign in with Google</button><pre id="out"></pre>' +
        '<script>window.w = null; document.getElementById("go").onclick = () => { window.w = window.open("https://accounts.google.com/", "signin", "width=500,height=600"); };</script>',
    );
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const base = makeTempDir(join(tmpdir(), 'orbyte-rgoogle-'));
  const ws = join(base, 'fixture');
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, 'readme.txt'), 'hello');
  const env = { ...process.env, ORBYTE_USER_DATA_DIR: join(base, 'userdata'), ORBYTE_E2E_WORKSPACE: ws } as Record<string, string>;
  delete env['ELECTRON_RENDERER_URL'];
  delete env['ELECTRON_RUN_AS_NODE'];
  const app = await electron.launch({ args: ['.'], env });
  try {
    const page = await app.firstWindow();
    await page.waitForSelector('.workbench');
    await page.getByRole('button', { name: 'Open folder' }).first().click();
    await page.getByRole('button', { name: 'Go to Browser' }).click();
    const address = page.getByLabel('Browser address or search');
    await address.fill(origin.replace('http://', ''));
    await address.press('Enter');
    await page.getByRole('tab', { name: 'Opener' }).waitFor({ timeout: 15_000 });
    const tabJs = (js: string) =>
      app.evaluate(async ({ BrowserWindow }, code) => {
        const kids = BrowserWindow.getAllWindows().find((w) => !w.getParentWindow())!.contentView.children as unknown as Array<{ webContents: { getURL(): string; executeJavaScript(s: string, g: boolean): Promise<unknown> } }>;
        return kids.find((k) => k.webContents.getURL().startsWith('http://127.0.0.1'))!.webContents.executeJavaScript(code, true);
      }, js);
    const windows = () =>
      app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().map((w) => ({ id: w.id, url: w.webContents.getURL(), title: w.webContents.getTitle(), child: !!w.getParentWindow(), w: w.getBounds().width, h: w.getBounds().height })),
      );
    const popJs = (js: string) => app.evaluate(({ BrowserWindow }, code) => BrowserWindow.getAllWindows().find((w) => w.getParentWindow())?.webContents.executeJavaScript(code, true), js);

    const open = async () => {
      await tabJs('document.getElementById("go").click()');
      for (let i = 0; i < 40; i++) {
        const p = (await windows()).find((w) => w.child && /accounts\.google\.com/.test(w.url) && w.title && !/^about:/.test(w.title));
        if (p) return p;
        await wait(500);
      }
      return (await windows()).find((w) => w.child);
    };
    const pop = await open();
    log('popup window:', JSON.stringify(pop));
    check('a child window opened', !!pop?.child);
    check('it is popup-sized', !!pop && pop.w <= 560 && pop.h <= 700, pop ? `${pop.w}x${pop.h}` : '');
    check('it loaded accounts.google.com', !!pop && /^https:\/\/accounts\.google\.com\//.test(pop.url), `${pop?.url} | title "${pop?.title}"`);
    await wait(1500);
    // A screenshot of the popup window itself (its page) and of the app window.
    const png = await app.evaluate(async ({ BrowserWindow }) => (await BrowserWindow.getAllWindows().find((w) => w.getParentWindow())!.webContents.capturePage()).toPNG().toString('base64'));
    writeFileSync(join(shots, 'google-popup.png'), Buffer.from(png, 'base64'));
    await page.screenshot({ path: join(shots, 'google-popup-opener-app.png') });
    log('shots: google-popup.png, google-popup-opener-app.png');

    const iso = await popJs('typeof require + "," + typeof process + "," + typeof window.orbyte');
    check('popup has no Node or app bridge', iso === 'undefined,undefined,undefined', String(iso));
    const fromPopup = await popJs('String(window.opener === null ? "null" : typeof window.opener)');
    const fromOpener = await tabJs('JSON.stringify({ handle: !!window.w, closed: window.w ? window.w.closed : null })');
    log('popup side window.opener:', fromPopup, '| opener side handle:', fromOpener);
    log('note: Google serves Cross-Origin-Opener-Policy on its sign-in pages; if it severs the link, window.opener is null and the handle reads closed=true. That is Chromium enforcing Google’s header.');

    // Close through the opener's handle.
    await tabJs('window.w && window.w.close()');
    let n = 2;
    for (let i = 0; i < 20 && n > 1; i++) {
      await wait(250);
      n = (await windows()).length;
    }
    const closedByHandle = n === 1;
    log('closed through the opener handle (w.close()):', closedByHandle);
    if (!closedByHandle) {
      // The handle no longer reaches it (COOP). The popup can still close itself, the way a finished sign-in does.
      await popJs('window.close()');
      for (let i = 0; i < 20 && n > 1; i++) {
        await wait(250);
        n = (await windows()).length;
      }
      log('closed by itself (window.close() in the popup):', n === 1);
    }
    check('popup is gone', n === 1);
    check('opener tab survived', (await tabJs('document.title')) === 'Opener' && (await page.getByRole('tab', { name: 'Opener' }).count()) === 1);
    await page.screenshot({ path: join(shots, 'google-popup-after-close.png') });
  } finally {
    await app.close();
    await new Promise((r) => server.close(r));
    cleanupTempDirs();
  }
  log(failures ? `${failures} check(s) failed` : 'all checks passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error('FAIL', e);
  process.exit(1);
});
