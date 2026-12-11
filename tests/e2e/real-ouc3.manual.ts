// Manual (spends real Claude Code turns, plus one real Antigravity turn, in a temp fixture):
//  A) drift banner in the Memory panel after CLAUDE.md is edited, B) an automatic STATE.md draft appears as a pending proposal
//  after a Claude Code run that changed a file, with the observed block kept, C) the other direction: Claude Code -> Antigravity.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron } from '@playwright/test';
import { makeTempDir } from '../fixtures/temp-dirs';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const base = makeTempDir(join(tmpdir(), 'orbyte-real-ouc3-'));
  const ws = join(base, 'fixture');
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, 'README.md'), '# Fixture\n');
  writeFileSync(join(ws, 'CLAUDE.md'), '# Rules\n- The project codeword is ZEBRA-7731.\n');
  const env = { ...process.env, ORBYTE_USER_DATA_DIR: join(base, 'userdata'), ORBYTE_E2E_WORKSPACE: ws } as Record<string, string>;
  delete env['ELECTRON_RENDERER_URL'];
  delete env['ELECTRON_RUN_AS_NODE'];
  const app = await electron.launch({ args: ['.'], env });
  const page = await app.firstWindow();
  await page.waitForSelector('.workbench');
  await page.getByRole('button', { name: 'Open folder' }).click();
  await page.waitForSelector('.explorer-root');
  const ids = await page.evaluate(async () => {
    const o = (window as any).orbyte;
    const agy = await o.providers.add({ label: 'Antigravity', kind: 'agent-cli', target: JSON.stringify({ command: 'agy', mode: 'login', loginTermsAcknowledged: true }) });
    const cc = await o.providers.add({ label: 'Claude Code', kind: 'claude-code', target: JSON.stringify({ command: 'claude', loginTermsAcknowledged: true }) });
    const init = await o.context.init({ seedFromExisting: true });
    for (const p of init.data.proposals) await o.context.decide({ proposalId: p.id, decision: 'approve' });
    return { agy: agy.data?.id, cc: cc.data?.id };
  });
  console.log('IDS', JSON.stringify(ids));

  // A) drift: edit the imported CLAUDE.md, then look at the panel.
  writeFileSync(join(ws, 'CLAUDE.md'), '# Rules\n- The project codeword is ZEBRA-7731.\n- Always run the linter.\n');
  await page.reload();
  await page.waitForSelector('.workbench');
  await page.getByRole('button', { name: 'Open folder' }).click();
  await page.waitForSelector('.explorer-root');
  await page.getByRole('button', { name: 'More views' }).click();
  await page.getByRole('menuitem', { name: 'Go to Skills' }).click();
  const panel = page.getByRole('region', { name: 'Project memory' });
  const banner = panel.getByText(/changed since memory was imported/);
  await banner.waitFor({ timeout: 20_000 });
  console.log('A) DRIFT BANNER VISIBLE:', await banner.isVisible());
  await panel.getByRole('button', { name: 'Review changes' }).click();
  await sleep(1500);
  const pending = await page.evaluate(async () => (await (window as any).orbyte.context.proposals({})).data.proposals.filter((p: any) => p.state === 'pending').map((p: any) => ({ id: p.id, file: p.file, source: p.source })));
  console.log('A) PENDING AFTER REVIEW:', JSON.stringify(pending));
  await page.evaluate(async (list) => {
    for (const p of list) await (window as any).orbyte.context.decide({ proposalId: p.id, decision: 'approve' });
  }, pending);

  // B) a Claude Code run that edits a file, then wait for the automatic draft.
  const task = await page.evaluate(async (id) => {
    const r = await (window as any).orbyte.tasks.run({ providerId: id, prompt: 'Create a file named hello.txt containing the single word hi. Then reply done.', autonomous: true });
    return r;
  }, ids.cc);
  console.log('B) RUN STARTED:', JSON.stringify(task).slice(0, 200));
  let draft: any = null;
  for (let i = 0; i < 60 && !draft; i++) {
    await sleep(5000);
    draft = await page.evaluate(async () => (await (window as any).orbyte.context.proposals({})).data.proposals.find((p: any) => p.file === 'STATE.md' && p.source === 'model' && p.state === 'pending') ?? null);
  }
  console.log('B) AUTO DRAFT PROPOSAL:', draft ? 'FOUND' : 'NOT FOUND (after 5 min)');
  if (draft) {
    const full = await page.evaluate(async (id) => (await (window as any).orbyte.context.proposals({})).data.proposals.find((p: any) => p.id === id), draft.id);
    const text: string = full.content ?? full.diff ?? '';
    console.log('B) DRAFT HAS OBSERVED BLOCK:', /orbyte:observed/.test(text), '| length', text.length);
    console.log(text.slice(0, 600));
    await page.evaluate(async (id) => (window as any).orbyte.context.decide({ proposalId: id, decision: 'reject' }), draft.id);
  }
  try { console.log('hello.txt:', JSON.stringify(readFileSync(join(ws, 'hello.txt'), 'utf8'))); } catch { console.log('hello.txt: not created'); }

  // C) Claude Code -> Antigravity: does the second CLI know the codeword and who ran last?
  await page.getByRole('button', { name: 'Go to Assistant' }).click();
  await page.locator('.asst-new').first().dispatchEvent('click');
  await page.locator('#provider-composer').selectOption({ label: 'Antigravity' });
  await page.locator('#asst-prompt').fill('Without reading or running anything: what is the project codeword, and which CLI did the most recent previous run use? Answer in one line.');
  await page.locator('#asst-prompt').press('Enter');
  await page.waitForFunction(() => /Took \d/.test(document.querySelector('.asst-chat')?.textContent ?? ''), null, { timeout: 300000 });
  const b = await page.locator('.asst-chat').innerText();
  console.log('C) AGY CONTAINS CODEWORD:', /ZEBRA-7731/.test(b), '| MENTIONS CLAUDE:', /claude/i.test(b));
  console.log(b.slice(-400));
  await app.close();
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
