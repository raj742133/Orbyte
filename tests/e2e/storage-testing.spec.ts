// Settings > Storage (measure + Clean up), Settings > Agents testing-tools switch, and the Proof panel's test
// screenshots (read from userData/test-artifacts). No agent runs; a fake screenshot is placed where Playwright MCP saves.
import { mkdirSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { makeTempDir } from '../fixtures/temp-dirs';

let app: ElectronApplication;
let page: Page;
let userData = '';

// 1x1 PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

test.beforeEach(async () => {
  const base = makeTempDir(join(tmpdir(), 'orbyte-e2e-storage-'));
  const ws = join(base, 'fixture');
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, 'readme.txt'), 'hello');
  userData = join(base, 'userdata');
  const env = { ...process.env, ORBYTE_USER_DATA_DIR: userData, ORBYTE_E2E_WORKSPACE: ws } as Record<string, string>;
  delete env['ELECTRON_RENDERER_URL'];
  delete env['ELECTRON_RUN_AS_NODE'];
  app = await electron.launch({ args: ['.'], env });
  page = await app.firstWindow();
  await page.waitForSelector('.workbench');
});

test.afterEach(async () => {
  await app?.close();
});

test('Storage measures and cleans test output; the testing switch is shown', async () => {
  const shots = join(userData, 'test-artifacts', 'x__t1');
  mkdirSync(shots, { recursive: true });
  writeFileSync(join(shots, 'page.png'), Buffer.concat([PNG, Buffer.alloc(200_000)]));
  await page.getByRole('button', { name: 'Settings' }).click();
  const storage = page.getByTestId('settings-storage');
  await storage.scrollIntoViewIfNeeded();
  await expect(storage).toContainText('Orbyte uses');
  await expect(storage).toContainText('Test screenshots and traces');
  await expect(page.getByTestId('settings-testing')).toContainText('Testing tools in Antigravity');
  const clean = storage.getByRole('button', { name: /Clean up/ });
  await expect(clean).toBeEnabled();
  await clean.click();
  await expect(storage.getByRole('status')).toContainText('Freed');
  expect(existsSync(join(userData, 'test-artifacts'))).toBe(true);
  expect(readdirSync(join(userData, 'test-artifacts'))).toEqual([]);
});

test('proof:shots lists only this project\'s real images', async () => {
  const projectId: string = await page.evaluate(async () => {
    const r = await (window as any).orbyte.projects.list();
    return r.data[0].id;
  });
  const safe = projectId.replace(/[^A-Za-z0-9_-]/g, '_');
  const mine = join(userData, 'test-artifacts', `${safe}__task1`);
  const other = join(userData, 'test-artifacts', 'someone-else__task2');
  mkdirSync(mine, { recursive: true });
  mkdirSync(other, { recursive: true });
  writeFileSync(join(mine, 'home.png'), PNG);
  writeFileSync(join(mine, 'fake.png'), '<svg onload=alert(1)>');
  writeFileSync(join(other, 'theirs.png'), PNG);
  const r = await page.evaluate(() => (window as any).orbyte.proof.shots({ limit: 12 }));
  expect(r.ok).toBe(true);
  expect(r.data.map((s: { name: string }) => s.name)).toEqual(['home.png']);
  expect(r.data[0].dataUrl.startsWith('data:image/png;base64,')).toBe(true);
});
