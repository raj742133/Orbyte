// Manual: real claude CLI, two turns in one chat. Run: npx playwright test --config=... is not used; run with tsx-like via node after build.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron } from '@playwright/test';
import { makeTempDir } from '../fixtures/temp-dirs';

(async () => {
  const base = makeTempDir(join(tmpdir(), 'orbyte-real-'));
  const ws = join(base, 'fixture');
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, 'README.md'), '# Fixture\nThe secret word is PINEAPPLE.\n');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: ws });
  const env = { ...process.env, ORBYTE_USER_DATA_DIR: join(base, 'userdata'), ORBYTE_E2E_WORKSPACE: ws } as Record<string, string>;
  delete env['ELECTRON_RENDERER_URL'];
  delete env['ELECTRON_RUN_AS_NODE'];
  const app = await electron.launch({ args: ['.'], env });
  const page = await app.firstWindow();
  await page.waitForSelector('.workbench');
  await page.getByRole('button', { name: 'Open folder' }).click();
  await page.waitForSelector('.explorer-root');
  const added = await page.evaluate(() => (window as any).orbyte.providers.add({ label: 'Antigravity CLI', kind: 'agent-cli', target: JSON.stringify({ command: 'agy', mode: 'login', loginTermsAcknowledged: true }) }));
  console.log('add provider:', JSON.stringify(added).slice(0, 200));
  await page.reload();
  await page.waitForSelector('.workbench');
  await page.getByRole('button', { name: 'Open folder' }).click();
  await page.waitForSelector('.explorer-root');
  await page.getByRole('button', { name: 'Go to Assistant' }).click();
  const send = async (t: string) => {
    await page.locator('#asst-prompt').fill(t);
    await page.locator('#asst-prompt').press('Enter');
  };
  await send('Read README.md and tell me what the secret word is. Answer briefly.');
  await page.waitForFunction(() => /PINEAPPLE/i.test(document.querySelector('.asst-chat')?.textContent ?? ''), null, { timeout: 180000 });
  console.log('turn 1 ok');
  await page.waitForSelector('.task-status[data-status="completed"]', { timeout: 60000 });
  await send('Without reading any file again, what was the secret word I asked about? Answer in one short sentence.');
  await page.waitForFunction(() => document.querySelectorAll('.msg-text').length >= 2 && !!document.querySelector('.task-status[data-status="completed"]'), null, { timeout: 180000 });
  console.log('turn 2 ok');
  const chats = await page.evaluate(() => (window as any).orbyte.tasks.list());
  console.log('chats:', chats.data.length);
  console.log((await page.locator('.asst-chat').innerText()).slice(0, 1500));
  await page.locator('.asst').screenshot({ path: join(tmpdir(), 'orbyte-real-agy.png') });
  await app.close();
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
