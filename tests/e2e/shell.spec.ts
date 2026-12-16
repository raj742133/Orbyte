// TESTING.md Phase 1 E2E: the real built app under Electron (rows 1, 2, 4, 5, 7, 8, 9).
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { cleanupTempDirs, makeTempDir } from '../fixtures/temp-dirs';

const PLAINTEXT = 'sk-e2e-test-value-not-a-real-key-0123456789';

async function launch(userData: string): Promise<{ app: ElectronApplication; page: Page }> {
  const env = { ...process.env, ORBYTE_USER_DATA_DIR: userData } as Record<string, string>;
  delete env['ELECTRON_RENDERER_URL'];
  delete env['ELECTRON_RUN_AS_NODE'];
  const app = await electron.launch({ args: ['.'], env });
  const page = await app.firstWindow();
  await page.waitForSelector('.workbench');
  return { app, page };
}

let userData: string;
let app: ElectronApplication;
let page: Page;

test.beforeEach(async () => {
  userData = makeTempDir(join(tmpdir(), 'orbyte-e2e-'));
  ({ app, page } = await launch(userData));
});
test.afterEach(async () => {
  await app?.close();
});




test('#5 production CSP is enforced: inline script does not run', async () => {
  const result = await page.evaluate(
    () =>
      new Promise<{ ran: boolean; violation: string | null }>((resolve) => {
        let violation: string | null = null;
        document.addEventListener('securitypolicyviolation', (e) => (violation = e.violatedDirective));
        const s = document.createElement('script');
        s.textContent = 'window.__inlineRan = true';
        document.body.appendChild(s);
        setTimeout(() => resolve({ ran: (window as unknown as Record<string, unknown>)['__inlineRan'] === true, violation }), 200);
      }),
  );
  expect(result.ran).toBe(false);
  expect(result.violation).toMatch(/script-src/);
  expect(await page.evaluate(() => fetch('https://example.com').then(() => 'fetched', () => 'blocked'))).toBe('blocked');
});

test('#6 IPC rejects malformed input from the real renderer', async () => {
  const res = await page.evaluate(() => (window as any).orbyte.settings.update({ theme: 'neon' }));
  expect(res).toMatchObject({ ok: false, code: 'VALIDATION' });
});

test('#8 theme and accent persist across a restart', async () => {
  await page.getByRole('button', { name: 'Settings' }).click();
  // Controlled radios flip only after the settings round trip: click, then wait for the state.
  await page.getByRole('radio', { name: 'light' }).click();
  await expect(page.getByRole('radio', { name: 'light' })).toBeChecked();
  await page.getByRole('radio', { name: 'teal' }).click();
  await expect(page.getByRole('radio', { name: 'teal' })).toBeChecked();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Settings' })).toBeFocused();
  await app.close();

  ({ app, page } = await launch(userData));
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(page.locator('html')).toHaveAttribute('data-accent', 'teal');
});

/** Answer the main-process confirmation dialog from the test (button 0 = approve, 1 = cancel). No production bypass. */
async function answerDialogs(a: ElectronApplication, button: 0 | 1): Promise<void> {
  await a.evaluate(({ dialog }, response) => {
    (dialog as { showMessageBox: unknown }).showMessageBox = async () => ({ response, checkboxChecked: false });
  }, button);
}

test('#9 secrets round-trip through real safeStorage; plaintext never on disk or in the renderer list', async () => {
  const status = await page.evaluate(() => (window as any).orbyte.secrets.status());
  test.skip(!(status.ok && status.data.available), 'OS encryption unavailable on this machine');

  // The renderer alone cannot save a secret: the user must approve it in the main-process dialog.
  await answerDialogs(app, 1);
  const refused = await page.evaluate((v) => (window as any).orbyte.secrets.store({ label: 'E2E', providerId: 'test', value: v }), PLAINTEXT);
  expect(refused).toMatchObject({ ok: false, code: 'PERMISSION_DENIED' });
  expect(await page.evaluate(() => (window as any).orbyte.secrets.list())).toEqual({ ok: true, data: [] });

  await answerDialogs(app, 0);
  const stored = await page.evaluate((v) => (window as any).orbyte.secrets.store({ label: 'E2E', providerId: 'test', value: v }), PLAINTEXT);
  expect(stored).toMatchObject({ ok: true, data: { label: 'E2E', providerId: 'test' } });
  const list = await page.evaluate(() => (window as any).orbyte.secrets.list());
  expect(JSON.stringify(list)).not.toContain(PLAINTEXT);
  expect(list.data).toHaveLength(1);
  await app.close();

  for (const f of readdirSync(userData, { recursive: true, withFileTypes: true })) {
    if (!f.isFile()) continue;
    expect(readFileSync(join(f.parentPath, f.name)).includes(Buffer.from(PLAINTEXT)), f.name).toBe(false);
  }
  ({ app, page } = await launch(userData));
  await answerDialogs(app, 0);
  const del = await page.evaluate((id) => (window as any).orbyte.secrets.delete({ id }), stored.data.id);
  expect(del).toEqual({ ok: true, data: { deleted: true } });
});

test('#10 keyboard focus shows a visible focus ring', async () => {
  await page.locator('body').click({ position: { x: 1, y: 1 } });
  let ring: { tag: string; style: string; width: number } | null = null;
  for (let i = 0; i < 10 && !ring; i++) {
    await page.keyboard.press('Tab');
    ring = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el || el === document.body || !el.matches(':focus-visible')) return null;
      const cs = getComputedStyle(el);
      return { tag: el.tagName, style: cs.outlineStyle, width: parseFloat(cs.outlineWidth) };
    });
  }
  expect(ring).not.toBeNull();
  expect(ring!.style).not.toBe('none');
  // 2px declared; Chromium snaps outlines to device pixels, so at 125% scaling the computed width is 1.6px.
  expect(ring!.width).toBeGreaterThan(1);
});


test('#7 corrupt database starts in read-only safe mode and refuses writes', async () => {
  await app.close();
  const dir = makeTempDir(join(tmpdir(), 'orbyte-e2e-corrupt-'));
  writeFileSync(join(dir, 'orbyte.sqlite'), 'not a database '.repeat(500));
  ({ app, page } = await launch(dir));
  await expect(page.getByRole('contentinfo', { name: 'Status' }).getByRole('status')).toContainText(/safe mode/i);
  const res = await page.evaluate(() => (window as any).orbyte.settings.update({ theme: 'dark' }));
  expect(res).toMatchObject({ ok: false, code: 'SAFE_MODE' });
  expect(JSON.stringify(await page.evaluate(() => (window as any).orbyte.app.getInfo()))).not.toContain(dir);
});

// Remove this file's temp dirs (workspace, user data) after the app has closed.
test.afterAll(() => cleanupTempDirs());

test('see-through window: the native material turns on and off (Windows 11 acrylic)', async () => {
  await page.getByRole('button', { name: 'Settings' }).click();
  const box = page.getByLabel('Let the desktop blur through the window');
  await box.check();
  // data-translucent is set only when the main process reports the material was applied.
  await expect(page.locator('html')).toHaveAttribute('data-translucent', '');
  await expect(page.getByText('does not support a see-through window')).toHaveCount(0);
  await box.uncheck();
  await expect(page.locator('html')).not.toHaveAttribute('data-translucent');
});
