// Manual (spends one real Claude Code turn): approved project memory must reach a real claude CLI run through Orbyte's adapter.
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron } from '@playwright/test';
import { makeTempDir } from '../fixtures/temp-dirs';

const AGY = process.argv[2] === 'agy';
(async () => {
  const base = makeTempDir(join(tmpdir(), 'orbyte-real-ctx-'));
  const ws = join(base, 'fixture');
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, 'README.md'), '# Fixture\n');
  const env = { ...process.env, ORBYTE_USER_DATA_DIR: join(base, 'userdata'), ORBYTE_E2E_WORKSPACE: ws } as Record<string, string>;
  delete env['ELECTRON_RENDERER_URL'];
  delete env['ELECTRON_RUN_AS_NODE'];
  const app = await electron.launch({ args: ['.'], env });
  const page = await app.firstWindow();
  await page.waitForSelector('.workbench');
  await page.getByRole('button', { name: 'Open folder' }).click();
  await page.waitForSelector('.explorer-root');
  const prov = AGY ? { label: 'Antigravity', kind: 'agent-cli', target: JSON.stringify({ command: 'agy', mode: 'login', loginTermsAcknowledged: true }) } : { label: 'Claude Code', kind: 'claude-code', target: JSON.stringify({ command: 'claude', loginTermsAcknowledged: true }) };
  await page.evaluate((p) => (window as any).orbyte.providers.add(p), prov);
  const out = await page.evaluate(async () => {
    const c = (window as any).orbyte.context;
    const init = await c.init({});
    for (const p of init.data.proposals) await c.decide({ proposalId: p.id, decision: 'approve' });
    const cur = await c.read({ file: 'PROJECT.md' });
    const pr = await c.propose({ file: 'PROJECT.md', content: '# P\n\n## Constraints\n- The project codeword is ZEBRA-7731.\n', baseSha: cur.data.sha256, source: 'user' });
    await c.decide({ proposalId: pr.data.id, decision: 'approve' });
    return 'ok';
  });
  console.log('memory approved:', out);
  await page.reload();
  await page.waitForSelector('.workbench');
  await page.getByRole('button', { name: 'Open folder' }).click();
  await page.waitForSelector('.explorer-root');
  await page.getByRole('button', { name: 'Go to Assistant' }).click();
  await page.locator('#asst-prompt').fill('Without reading or running anything, what is the project codeword? Reply with just the codeword.');
  await page.locator('#asst-prompt').press('Enter');
  await page.waitForSelector('.task-status[data-status="completed"], .task-status[data-status="failed"]', { timeout: 240000 });
  const text = await page.locator('.asst-chat').innerText();
  console.log('REPLY CONTAINS CODEWORD:', /ZEBRA-7731/.test(text));
  console.log(text.slice(0, 600));
  await app.close();
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
