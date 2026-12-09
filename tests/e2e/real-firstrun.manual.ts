// Manual (spends one real Claude Code turn): an EMPTY folder + first prompt must create .orbyte/context memory and show live code.
import { existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron } from '@playwright/test';
import { makeTempDir } from '../fixtures/temp-dirs';

(async () => {
  const base = makeTempDir(join(tmpdir(), 'orbyte-real-first-'));
  const ws = join(base, 'empty');
  mkdirSync(ws, { recursive: true });
  const env = { ...process.env, ORBYTE_USER_DATA_DIR: join(base, 'userdata'), ORBYTE_E2E_WORKSPACE: ws } as Record<string, string>;
  delete env['ELECTRON_RENDERER_URL'];
  delete env['ELECTRON_RUN_AS_NODE'];
  const app = await electron.launch({ args: ['.'], env });
  const page = await app.firstWindow();
  await page.waitForSelector('.workbench');
  await page.getByRole('button', { name: 'Open folder' }).click();
  await page.waitForSelector('.explorer-root');
  await page.evaluate((p) => (window as any).orbyte.providers.add(p), { label: 'Claude Code', kind: 'claude-code', target: JSON.stringify({ command: 'claude', loginTermsAcknowledged: true }) });
  await page.reload();
  await page.waitForSelector('.workbench');
  await page.getByRole('button', { name: 'Open folder' }).click();
  await page.waitForSelector('.explorer-root');
  await page.getByRole('button', { name: 'Go to Assistant' }).click();
  console.log('memory before prompt:', existsSync(join(ws, '.orbyte/context/PROJECT.md')));
  await page.locator('#asst-prompt').fill('Create a file hello.js that prints "hi". Use the Write tool. Reply "done".');
  await page.locator('#asst-prompt').press('Enter');
  await page.evaluate(() => { (window as any).__ev = []; (window as any).orbyte.events.on('tasks:progress', (e: any) => (window as any).__ev.push({ t: e.text, code: (e.code ?? '').slice(0, 60) })); });
  let sawLive = '';
  const t0 = Date.now();
  while (Date.now() - t0 < 240000) {
    const el = page.locator('.live-code pre');
    if (await el.count()) sawLive ||= (await el.first().innerText()).slice(0, 200);
    if (await page.locator('.task-status[data-status="completed"], .task-status[data-status="failed"]').count()) break;
    await page.waitForTimeout(300);
  }
  await page.waitForTimeout(3000);
  console.log('EVENTS', JSON.stringify(await page.evaluate(() => (window as any).__ev)));
  console.log('LIVE CODE SEEN:', JSON.stringify(sawLive));
  for (const f of ['PROJECT.md', 'STATE.md', 'local/HANDOFF.md']) console.log(f, existsSync(join(ws, '.orbyte/context', f)));
  console.log('hello.js', existsSync(join(ws, 'hello.js')));
  console.log((await page.locator('.asst-chat').innerText()).slice(0, 400));
  await app.close();
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
