// Phase 8 E2E: the Skills panel in the real app. Offline: only inputs that are refused before any request.
import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { cleanupTempDirs, makeTempDir } from '../fixtures/temp-dirs';

let userData: string;
let app: ElectronApplication;
let page: Page;

test.beforeEach(async () => {
  userData = makeTempDir(join(tmpdir(), 'orbyte-e2e-skills-'));
  const env = { ...process.env, ORBYTE_USER_DATA_DIR: userData } as Record<string, string>;
  delete env['ELECTRON_RENDERER_URL'];
  delete env['ELECTRON_RUN_AS_NODE'];
  app = await electron.launch({ args: ['.'], env });
  page = await app.firstWindow();
  await page.waitForSelector('.workbench');
});
test.afterEach(async () => {
  await app?.close();
});

test('Skills panel lists nothing on a fresh profile and refuses a non-GitHub source without a request', async () => {
  await page.getByRole('button', { name: 'More views' }).click();
  await page.getByRole('menuitem', { name: 'Go to Skills' }).click();
  const skills = page.getByRole('region', { name: 'Skills' });
  await expect(skills.getByTestId('skills-empty')).toHaveText('No skills installed.');

  await skills.getByLabel('GitHub source').fill('https://evil.example/owner/repo');
  await skills.getByRole('button', { name: 'Inspect', exact: true }).click();
  await expect(skills.getByTestId('skills-error')).toContainText('GitHub source');
  await expect(skills.getByTestId('skills-preview')).toHaveCount(0);
  expect(readdirSync(userData)).not.toContain('skills');
});

test('skills IPC validates names and tokens from the real renderer', async () => {
  const res = await page.evaluate(async () => {
    const s = (window as any).orbyte.skills;
    return {
      list: await s.list(),
      traversal: await s.uninstall({ scope: 'machine', name: '../../x' }),
      token: await s.install({ token: 'x', name: 'demo' }),
      unknown: await s.install({ token: '00000000-0000-4000-8000-000000000000', name: 'demo' }),
      project: await s.inspect({ source: 'owner/repo', scope: 'project' }),
    };
  });
  expect(res.list).toEqual({ ok: true, data: { projectAvailable: false, skills: [] } });
  expect(res.traversal).toMatchObject({ ok: false, code: 'VALIDATION' });
  expect(res.token).toMatchObject({ ok: false, code: 'VALIDATION' });
  expect(res.unknown).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  expect(res.project).toMatchObject({ ok: false, code: 'VALIDATION' }); // no open folder: refused before any request
});

// Remove this file's temp dirs (workspace, user data) after the app has closed.
test.afterAll(() => cleanupTempDirs());
