// Manual: real claude CLI, driven ONLY through the Missions panel buttons, then two real workers at once (concurrency 2, unpackaged pilot flag).
// Mission 1 approvals are clicked in the panel ("Approve and write"); the two-worker part answers them over IPC. Throwaway repo, LF line endings.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron } from '@playwright/test';
import { makeTempDir } from '../fixtures/temp-dirs';

const base = makeTempDir(join(tmpdir(), 'orbyte-realui-'));
const ws = join(base, 'fixture');
const g = (...a: string[]) => execFileSync('git', a, { cwd: ws, encoding: 'utf8' });
const plan = (nodes: { id: string; file: string }[]) => JSON.stringify({ title: 'ui', concurrency: 2, nodes: nodes.map((n) => ({ id: n.id, title: n.id, prompt: `Create the file ${n.file} containing exactly the single line "hello ${n.id}". Change nothing else.`, ownedPaths: [n.file] })) });

(async () => {
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, 'README.md'), '# Fixture\n');
  g('init', '-q', '-b', 'main');
  for (const [k, v] of [['user.email', 't@t'], ['user.name', 't'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) g('config', k!, v!);
  g('add', '.');
  g('commit', '-q', '-m', 'init');
  const head = g('rev-parse', 'HEAD');
  const env = { ...process.env, ORBYTE_USER_DATA_DIR: join(base, 'ud'), ORBYTE_E2E_WORKSPACE: ws, ORBYTE_MISSION_CONCURRENCY: '2' } as Record<string, string>;
  delete env['ELECTRON_RENDERER_URL'];
  delete env['ELECTRON_RUN_AS_NODE'];
  const app = await electron.launch({ args: ['.'], env });
  const page = await app.firstWindow();
  await page.waitForSelector('.workbench');
  await page.evaluate(() => (window as any).orbyte.providers.add({ label: 'Claude Code', kind: 'claude-code', target: JSON.stringify({ command: 'claude', loginTermsAcknowledged: true }) }));
  await page.reload();
  await page.waitForSelector('.workbench');
  await page.getByRole('button', { name: 'Open folder' }).click();
  await page.waitForSelector('.explorer-root');
  await page.getByRole('menubar').getByRole('menuitem', { name: 'View' }).click();
  await page.getByRole('menu', { name: 'View' }).getByRole('menuitem', { name: 'Preview' }).click();
  const panel = page.getByRole('region', { name: 'Mission Control' });
  await panel.getByRole('button', { name: 'Missions' }).click();

  // Answers worker edit approvals while we wait; reports the peak number of workers running at once.
  let peak = 0;
  let maxCards = 0;
  let holdForTwo = false;
  let labels: string[] | null = null;
  let cur = '';
  const started = async () => { await page.waitForTimeout(1500); cur = ((await panel.getByTestId('mission-note').innerText()).match(/Started (\S+)/) ?? [])[1] ?? ''; console.log('started:', cur || 'NOT STARTED: ' + (await panel.getByTestId('mission-note').innerText())); };
  const settle = async (label: string, maxS = 240, viaPanel = false) => {
    for (let i = 0; i < maxS / 2; i++) {
      if (viaPanel) {
        const b = panel.getByRole('button', { name: 'Approve and write' });
        maxCards = Math.max(maxCards, await b.count()); if ((await b.count()) >= 2 && !labels) { labels = await panel.getByTestId('mission-approvals').locator('.small strong').allInnerTexts(); const t = await panel.getByTestId('mission-approvals').innerText(); console.log('approval card text:', JSON.stringify(t.replace(/\s+/g, ' ').slice(0, 300))); }
        if (await b.count() && (!holdForTwo || (await b.count()) >= 2 || i > 40)) { console.log('clicking Approve and write in the panel'); await b.first().click(); }
      }
      const pend: any = viaPanel ? { data: [] } : await page.evaluate(() => (window as any).orbyte.approvals.pending());
      for (const it of pend.data ?? []) await page.evaluate(([t, p]) => (window as any).orbyte.approvals.decide({ taskId: t, patchId: p, decision: 'approve' }), [it.taskId, it.patch.id] as const);
      const l: any = await page.evaluate(() => (window as any).orbyte.missions.list());
      const m = l.data.find((x: any) => x.missionId === cur);
      if (!m) { console.log('no mission yet; note:', await panel.getByTestId('mission-note').innerText().catch(() => '(none)')); await new Promise((r) => setTimeout(r, 2000)); continue; }
      const running = Object.values(m.nodes).filter((n: any) => n.state === 'running').length;
      peak = Math.max(peak, running);
      if (!m.running) return console.log(label, JSON.stringify(Object.fromEntries(Object.entries(m.nodes).map(([k, v]: any) => [k, v.state]))));
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error(label + ' did not finish');
  };

  // 1) one worker via the buttons: Start, Review diff, Merge, Delete worktrees
  await panel.locator('.mission-json').evaluate((d: HTMLDetailsElement) => { d.open = true; });
  await panel.getByLabel('Mission plan (JSON)').fill(plan([{ id: 'one', file: 'one.txt' }]));
  await panel.getByRole('button', { name: 'Start mission' }).click();
  await started();
  await settle('ui mission 1', 240, true);
  await panel.getByRole('button', { name: 'Review diff' }).click();
  console.log('diff shown:', /hello one/.test(await panel.locator('pre').first().innerText()));
  await panel.getByRole('button', { name: 'Merge', exact: true }).click();
  await panel.getByText('Merged one').waitFor({ timeout: 15000 });
  console.log('merged via UI; one.txt:', JSON.stringify(readFileSync(join(ws, 'one.txt'), 'utf8')), '| HEAD unchanged:', g('rev-parse', 'HEAD') === head);
  await panel.getByRole('button', { name: 'Delete worktrees' }).click();
  await page.waitForTimeout(2500);
  console.log('branches left:', JSON.stringify(g('branch', '--list', 'orbyte/*').trim()));
  g('add', '-A'); g('commit', '-q', '-m', 'accept one');

  // 1b) Reject button: the file must not be written
  await panel.locator('.mission-json').evaluate((d: HTMLDetailsElement) => { d.open = true; });
  await panel.getByLabel('Mission plan (JSON)').fill(plan([{ id: 'rej', file: 'rej.txt' }]));
  await panel.getByRole('button', { name: 'Start mission' }).click();
  await started();
  let rejected = 0;
  for (let i = 0; i < 120; i++) {
    const rb = panel.getByRole('button', { name: 'Reject' });
    if (await rb.count()) { await rb.first().click(); rejected++; console.log('clicked Reject in the panel'); }
    const q: any = await page.evaluate(() => (window as any).orbyte.missions.list());
    const m = q.data.find((x: any) => x.missionId === cur);
    if (m && !m.running) { console.log('reject mission', JSON.stringify(Object.fromEntries(Object.entries(m.nodes).map(([k, v]: any) => [k, v.state])))); break; }
    await page.waitForTimeout(2000);
  }
  console.log('rejects clicked:', rejected, '| rej.txt written in worktree-merged tree:', existsSync(join(ws, 'rej.txt')), '| primary clean:', g('status', '--porcelain') === '');

  // 2) Cancel button on a running mission
  await panel.locator('.mission-json').evaluate((d: HTMLDetailsElement) => { d.open = true; });
  await panel.getByLabel('Mission plan (JSON)').fill(plan([{ id: 'slow', file: 'slow.txt' }]));
  await panel.getByRole('button', { name: 'Start mission' }).click();
  await started();
  await panel.getByRole('button', { name: 'Cancel' }).first().waitFor({ timeout: 20000 });
  await panel.getByRole('button', { name: 'Cancel' }).first().click();
  for (let i = 0; i < 30; i++) { const q: any = await page.evaluate(() => (window as any).orbyte.missions.list()); if (!q.data.some((m: any) => m.running)) break; await page.waitForTimeout(2000); }
  const l2: any = await page.evaluate(() => (window as any).orbyte.missions.list());
  console.log('after Cancel:', JSON.stringify(l2.data.map((m: any) => ({ running: m.running, nodes: Object.values(m.nodes).map((n: any) => n.state) }))));

  // 3) two real workers at once
  const head2 = g('rev-parse', 'HEAD');
  await panel.locator('.mission-json').evaluate((d: HTMLDetailsElement) => { d.open = true; });
  await panel.getByLabel('Mission plan (JSON)').fill(plan([{ id: 'wa', file: 'wa.txt' }, { id: 'wb', file: 'wb.txt' }]));
  await panel.getByRole('button', { name: 'Start mission' }).click();
  await started();
  holdForTwo = true; // do not click until both workers' edits are pending at once (or ~80s pass)
  await settle('two-worker mission', 240, true);
  console.log('peak workers running at once:', peak, '| primary HEAD unchanged:', g('rev-parse', 'HEAD') === head2, '| primary clean:', g('status', '--porcelain') === '', '| max approval cards at once:', maxCards);
  await app.close();
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
