// Tauri-build versions of the shell security checks whose Electron specs (shell.spec.ts #1, #2, #4, #11) read
// Electron main-process state. Run with the Tauri harness (see playwright.tauri.config.ts).
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { cleanupTempDirs, makeTempDir } from '../fixtures/temp-dirs';

let app: ElectronApplication;
let page: Page;

test.beforeEach(async () => {
  const base = makeTempDir(join(tmpdir(), 'orbyte-e2e-tauri-'));
  app = await electron.launch({ args: ['.'], env: { ...process.env, ORBYTE_USER_DATA_DIR: join(base, 'userdata') } as Record<string, string> });
  page = await app.firstWindow();
  await page.waitForSelector('.workbench');
});
test.afterEach(async () => {
  await app?.close();
});
test.afterAll(() => cleanupTempDirs());

test('T1 launches from the app origin with all regions', async () => {
  await expect(page).toHaveTitle('Orbyte');
  expect(new URL(page.url()).origin).toBe('http://tauri.localhost');
  // A release build shows the first-run welcome (debug E2E runs skip it); mark it seen, as the other specs do.
  if (await page.locator('.onboarding-backdrop').count()) {
    await page.evaluate(() => localStorage.setItem('orbyte:onboarded', '1'));
    await page.reload();
    await page.waitForSelector('.workbench');
  }
  await expect(page.getByRole('region', { name: 'Explorer' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Terminal' })).toBeHidden();
  await page.getByRole('button', { name: 'Go to Terminal' }).click();
  await expect(page.getByRole('region', { name: 'Terminal' })).toBeVisible();
  await expect(page.getByRole('main', { name: 'Editor' })).toBeVisible();
  await page.getByRole('button', { name: 'Go to Assistant' }).click();
  await expect(page.getByRole('contentinfo', { name: 'Status' }).getByRole('status')).toContainText(/v\d+\.\d+\.\d+/);
});

test('T2 renderer is isolated: no Node, no Tauri globals, frozen minimal bridge', async () => {
  const probe = await page.evaluate(() => {
    const w = window as unknown as Record<string, unknown>;
    const orbyte = w['orbyte'] as Record<string, Record<string, unknown>>;
    const desc = Object.getOwnPropertyDescriptor(window, 'orbyte');
    return {
      require: typeof w['require'],
      process: typeof w['process'],
      buffer: typeof w['Buffer'],
      tauriGlobal: typeof w['__TAURI__'],
      keys: Object.keys(orbyte).length,
      settingsKeys: Object.keys(orbyte['settings']!).sort(),
      frozen: Object.isFrozen(orbyte) && Object.isFrozen(orbyte['settings']),
      writable: !!desc?.writable || !!desc?.set,
    };
  });
  expect(probe).toEqual({ require: 'undefined', process: 'undefined', buffer: 'undefined', tauriGlobal: 'undefined', keys: 30, settingsKeys: ['get', 'update'], frozen: true, writable: false });
});

test('T3 unknown channels and events are refused', async () => {
  const r = await page.evaluate(async () => {
    const o = (window as unknown as { orbyte: { events: { on(e: string, f: () => void): unknown } } }).orbyte;
    let threw = '';
    try {
      o.events.on('nope', () => undefined);
    } catch (e) {
      threw = (e as Error).name;
    }
    return threw;
  });
  expect(r).toBe('TypeError');
});

test('T4 window.open is denied and foreign navigation is blocked', async () => {
  expect(await page.evaluate(() => window.open('https://example.com') === null)).toBe(true);
  expect(app.windows()).toHaveLength(1);
  // Ask over a raw CDP session: Playwright's page API waits forever for a navigation the app blocks.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Runtime.evaluate', { expression: "location.href = 'https://example.com/'; 0" });
  await new Promise((r) => setTimeout(r, 800));
  const after = await cdp.send('Runtime.evaluate', { expression: "location.origin + '|' + !!document.querySelector('.workbench')", returnByValue: true });
  expect(after.result.value).toBe('http://tauri.localhost|true');
});
