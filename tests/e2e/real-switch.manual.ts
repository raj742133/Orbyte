// Manual (spends one real agy turn and one real Claude Code turn, in a temp fixture): memory must survive switching CLIs.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron } from '@playwright/test';
import { makeTempDir } from '../fixtures/temp-dirs';

(async () => {
  const base = makeTempDir(join(tmpdir(), 'orbyte-real-switch-'));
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
  await page.evaluate(async () => {
    const o = (window as any).orbyte;
    await o.providers.add({ label: 'Antigravity', kind: 'agent-cli', target: JSON.stringify({ command: 'agy', mode: 'login', loginTermsAcknowledged: true }) });
    await o.providers.add({ label: 'Claude Code', kind: 'claude-code', target: JSON.stringify({ command: 'claude', loginTermsAcknowledged: true }) });
    const c = o.context;
    const init = await c.init({});
    for (const p of init.data.proposals) await c.decide({ proposalId: p.id, decision: 'approve' });
    const cur = await c.read({ file: 'PROJECT.md' });
    const pr = await c.propose({ file: 'PROJECT.md', content: '# P\n\n## Constraints\n- The project codeword is ZEBRA-7731.\n', baseSha: cur.data.sha256, source: 'user' });
    await c.decide({ proposalId: pr.data.id, decision: 'approve' });
  });
  await page.reload();
  await page.waitForSelector('.workbench');
  await page.getByRole('button', { name: 'Open folder' }).click();
  await page.waitForSelector('.explorer-root');
  await page.getByRole('button', { name: 'Go to Assistant' }).click();

  const run = async (label: string, prompt: string) => {
    await page.locator('#provider-composer').selectOption({ label });
    await page.locator('#asst-prompt').fill(prompt);
    await page.locator('#asst-prompt').press('Enter');
    await page.waitForFunction(() => /Took \d/.test(document.querySelector('.asst-chat')?.textContent ?? ''), null, { timeout: 300000 });
    const text = await page.locator('.asst-chat').innerText();
    return text;
  };
  const a = await run('Antigravity', 'Without reading or running anything, reply with just: OK');
  console.log('AGY REPLY:', a.slice(-200).replace(/\s+/g, ' '));
  await new Promise((r) => setTimeout(r, 3000));
  console.log('STATE.md after agy run:\n', readFileSync(join(ws, '.orbyte/context/STATE.md'), 'utf8'));
  await page.locator('.asst-new').first().dispatchEvent('click');
  const b = await run('Claude Code', 'Without reading or running anything: what is the project codeword, and which CLI did the most recent previous run use? Answer in one line.');
  console.log('CLAUDE REPLY CONTAINS CODEWORD:', /ZEBRA-7731/.test(b), '| MENTIONS ANTIGRAVITY:', /antigravity|agy/i.test(b));
  console.log(b.slice(-500));
  await app.close();
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
