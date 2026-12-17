// IDE layout: Explorer left, Assistant right, hide/show icons and shortcuts; the microphone button; Quick open that also
// searches inside files; a typed model id in the composer.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { cleanupTempDirs, makeTempDir } from '../fixtures/temp-dirs';

let app: ElectronApplication;
let page: Page;

test.beforeEach(async () => {
  const base = makeTempDir(join(tmpdir(), 'orbyte-e2e-panels-'));
  const ws = join(base, 'fixture');
  mkdirSync(join(ws, 'src'), { recursive: true });
  writeFileSync(join(ws, 'README.md'), '# Fixture\n');
  writeFileSync(join(ws, 'src', 'cart.ts'), 'export const DISCOUNT_RATE = 0.1;\n');
  const git = (...a: string[]) => execFileSync('git', a, { cwd: ws });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  git('config', 'commit.gpgsign', 'false');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  app = await electron.launch({ args: ['.'], env: { ...process.env, ORBYTE_USER_DATA_DIR: join(base, 'userdata'), ORBYTE_E2E_WORKSPACE: ws } as Record<string, string> });
  page = await app.firstWindow();
  await page.waitForSelector('.workbench');
  await page.getByRole('button', { name: 'Open folder' }).first().click();
  await expect(page.locator('.explorer-root')).toContainText('fixture', { timeout: 20_000 });
});
test.afterEach(async () => {
  await app?.close();
});
test.afterAll(() => cleanupTempDirs());

const box = async (sel: string) => (await page.locator(sel).first().boundingBox())!;

test('Explorer is on the left, the Assistant on the right, and each can be hidden and shown', async () => {
  const ex = await box('.area-explorer');
  const ed = await box('.area-editor');
  const as = await box('.area-assistant');
  expect(ex.x).toBeLessThan(ed.x);
  expect(ed.x).toBeLessThan(as.x);

  await page.getByRole('button', { name: 'Hide Explorer' }).click();
  await expect(page.locator('.workbench')).toHaveAttribute('data-explorer', 'closed');
  await expect(page.locator('.area-explorer')).toBeHidden();
  await page.getByRole('button', { name: 'Show Explorer' }).click();
  await expect(page.locator('.area-explorer')).toBeVisible();

  await page.getByRole('button', { name: 'Hide Assistant' }).click();
  await expect(page.locator('.area-assistant')).toBeHidden();
  await page.keyboard.press('Control+Alt+b');
  await expect(page.locator('.area-assistant')).toBeVisible();
  await page.keyboard.press('Control+b');
  await expect(page.locator('.area-explorer')).toBeHidden();
});

test('the microphone button: hold to talk when voice is on; one click turns it back on when off', async () => {
  const mic = page.locator('[data-point="voice-button"]');
  await expect(mic).toHaveAttribute('aria-label', 'Hold to talk');
  await page.getByRole('menuitem', { name: 'View' }).first().click();
  await page.getByRole('menuitemcheckbox', { name: /Voice commands/ }).click();
  await expect(mic).toHaveAttribute('aria-label', 'Turn on voice commands');
  await mic.click();
  await expect(mic).toHaveAttribute('aria-label', 'Hold to talk');
});

test('Quick open also finds text inside files', async () => {
  await page.keyboard.press('Control+P');
  await page.keyboard.type('DISCOUNT_RATE');
  await expect(page.getByText('DISCOUNT_RATE').first()).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole('dialog').getByText('cart.ts').first()).toBeVisible();
});

test('the command palette reaches panels, layout, theme and settings switches', async () => {
  const palette = async (q: string) => {
    await page.keyboard.press('Control+Shift+p');
    await page.getByRole('textbox', { name: 'Command' }).fill(q);
    await expect(page.getByRole('listbox', { name: 'Commands' }).getByRole('option').first()).toContainText(q);
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog', { name: 'Command palette' })).toHaveCount(0);
  };
  await palette('Toggle Explorer');
  await expect(page.locator('.area-explorer')).toBeHidden();
  await palette('Toggle Explorer');
  await expect(page.locator('.area-explorer')).toBeVisible();
  await palette('Theme Light');
  await expect
    .poll(() => page.evaluate(async () => ((await (window as unknown as { orbyte: { settings: { get(a: object): Promise<{ data: { theme: string } }> } } }).orbyte.settings.get({})).data.theme)))
    .toBe('light');
  await palette('Turn Off Voice Commands');
  await expect(page.locator('[data-point="voice-button"]')).toHaveAttribute('aria-label', 'Turn on voice commands');
  await palette('Open Settings');
  await expect(page.getByRole('dialog', { name: /Settings/ })).toBeVisible();
});

test('Settings > Updates: the opt-in start-up check is off by default and can be switched on', async () => {
  await page.keyboard.press('Control+Shift+p');
  await page.getByRole('textbox', { name: 'Command' }).fill('Open Settings');
  await page.keyboard.press('Enter');
  const sw = page.getByRole('switch', { name: 'Check for updates at start' });
  await expect(sw).not.toBeChecked();
  await sw.click();
  await expect(sw).toBeChecked();
});

test('Missions: a template fills the plan, and the plan can be saved as your own template', async () => {
  await page.keyboard.press('Control+Shift+p');
  await page.getByRole('textbox', { name: 'Command' }).fill('Open Missions');
  await page.keyboard.press('Enter');
  const fold = page.getByRole('button', { name: 'Missions', exact: true });
  if ((await fold.count()) && (await fold.first().getAttribute('aria-expanded')) === 'false') await fold.first().click();
  await page.getByRole('combobox', { name: 'Template' }).selectOption('upgrade-dep');
  await page.getByRole('textbox', { name: 'Package' }).fill('zod');
  await page.getByRole('button', { name: 'Use template' }).click();
  await expect(page.getByLabel('Mission plan (JSON)')).toHaveValue(/"Upgrade zod"/);
  await page.getByRole('button', { name: 'Save as template' }).click();
  await expect(page.getByRole('combobox', { name: 'Template' }).locator('option', { hasText: 'Upgrade zod (yours)' })).toHaveCount(1);
});

test('Source control: the pull request form has a description that can be filled from the branch commits', async () => {
  await page.keyboard.press('Control+Shift+p');
  await page.getByRole('textbox', { name: 'Command' }).fill('Open Source Control');
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: /Pull requests & issues/ }).click();
  await expect(page.getByRole('textbox', { name: 'Pull request description' })).toBeVisible();
  // The fixture has no origin, so there is no default branch to compare with; the form says so instead of guessing.
  await page.getByRole('button', { name: "Fill from this branch's commits" }).click();
  await expect(page.getByText('No commits on this branch that the default branch does not already have.')).toBeVisible();
});

test('command bar: "approve the patch" asks first, and says so when nothing is waiting', async () => {
  await page.keyboard.press('Alt+Space');
  await page.getByLabel('What do you want to do?').fill('approve the patch');
  await expect(page.locator('.cmdbar-plan')).toContainText('asks first');
  await page.keyboard.press('Enter');
  const plan = page.getByRole('alertdialog', { name: 'Confirm this plan' });
  await expect(plan).toContainText('Approve the oldest change waiting in fixture');
  await page.keyboard.press('Enter'); // yes
  await expect(page.getByText('No change is waiting for approval in fixture.')).toBeVisible();
});

test('Settings > Report a problem: a redacted report you can read and copy', async () => {
  await page.evaluate(() => setTimeout(() => {
    throw new Error('test boom with sk-ant-api03-abcdefghijklmnopqrstuvwxyz');
  }, 0));
  await page.keyboard.press('Control+Shift+p');
  await page.getByRole('textbox', { name: 'Command' }).fill('Open Settings');
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Make a report' }).click();
  const report = page.getByRole('textbox', { name: 'Problem report' });
  await expect(report).toHaveValue(/Orbyte \d+\.\d+\.\d+/);
  await expect(report).toHaveValue(/test boom/);
  await expect(report).not.toHaveValue(/sk-ant-api03-abcdefghijklmnopqrstuvwxyz/);
});

test('Usage history opens from the palette and shows totals per period', async () => {
  await page.keyboard.press('Control+Shift+p');
  await page.getByRole('textbox', { name: 'Command' }).fill('Usage History');
  await page.keyboard.press('Enter');
  const dlg = page.getByRole('dialog', { name: 'Usage history' });
  await expect(dlg).toBeVisible();
  await expect(dlg.getByLabel('Totals')).toContainText('runs');
  await expect(dlg.getByRole('list', { name: 'Tokens per day' }).locator('li')).toHaveCount(7);
  await dlg.getByLabel('Period').selectOption('30');
  await expect(dlg.getByRole('list', { name: 'Tokens per day' }).locator('li')).toHaveCount(30);
  await expect(dlg).toContainText('No runs recorded in this period.');
});
