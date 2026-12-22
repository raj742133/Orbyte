// Manual (spends two real Claude Code turns): OUC-5. Approved project memory lives only in the PRIMARY checkout (untracked),
// so a worker can only know the codeword if the mission pinned it. Two workers (concurrency 2) each write the codeword to a file.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron } from '@playwright/test';
import { makeTempDir } from '../fixtures/temp-dirs';

const base = makeTempDir(join(tmpdir(), 'orbyte-realmctx-'));
const ws = join(base, 'fixture');
const g = (...a: string[]) => execFileSync('git', a, { cwd: ws, encoding: 'utf8' });
const plan = JSON.stringify({
  title: 'ctx',
  concurrency: 2,
  nodes: ['wa', 'wb'].map((id) => ({
    id,
    title: id,
    prompt: `Without searching, running or reading any file, take the project codeword from your project memory and create the file ${id}.txt containing just that codeword. Change nothing else.`,
    ownedPaths: [`${id}.txt`],
  })),
});

(async () => {
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, 'README.md'), '# Fixture\n');
  g('init', '-q', '-b', 'main');
  for (const [k, v] of [['user.email', 't@t'], ['user.name', 't'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) g('config', k!, v!);
  g('add', '.');
  g('commit', '-q', '-m', 'init');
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
  await page.evaluate(async () => {
    const c = (window as any).orbyte.context;
    const init = await c.init({});
    for (const p of init.data.proposals) await c.decide({ proposalId: p.id, decision: 'approve' });
    const cur = await c.read({ file: 'PROJECT.md' });
    const pr = await c.propose({ file: 'PROJECT.md', content: '# P\n\n## Constraints\n- The project codeword is OKAPI-4417.\n', baseSha: cur.data.sha256, source: 'user' });
    await c.decide({ proposalId: pr.data.id, decision: 'approve' });
  });
  console.log('memory approved; tracked in git:', g('ls-files', '.orbyte').trim() !== '');
  await page.getByRole('menubar').getByRole('menuitem', { name: 'View' }).click();
  await page.getByRole('menu', { name: 'View' }).getByRole('menuitem', { name: 'Preview' }).click();
  const panel = page.getByRole('region', { name: 'Mission Control' });
  await panel.getByRole('button', { name: 'Missions' }).click();
  await panel.locator('.mission-json').evaluate((d: HTMLDetailsElement) => { d.open = true; });
  await panel.getByLabel('Mission plan (JSON)').fill(plan);
  await panel.getByRole('button', { name: 'Start mission' }).click();
  await page.waitForTimeout(1500);
  const note = await panel.getByTestId('mission-note').innerText();
  const cur = (note.match(/Started (\S+)/) ?? [])[1] ?? '';
  console.log('started:', cur || 'NOT STARTED: ' + note);
  for (let i = 0; i < 150; i++) {
    const b = panel.getByRole('button', { name: 'Approve and write' });
    if (await b.count()) await b.first().click();
    const l: any = await page.evaluate(() => (window as any).orbyte.missions.list());
    const m = l.data.find((x: any) => x.missionId === cur);
    if (m && i === 3) console.log('memory status:', JSON.stringify(m.memory));
    if (m && !m.running) {
      console.log('states:', JSON.stringify(Object.fromEntries(Object.entries(m.nodes).map(([k, v]: any) => [k, v.state]))));
      break;
    }
    await page.waitForTimeout(2000);
  }
  await page.waitForTimeout(8000);
  console.log('memory chip in panel:', await panel.getByTestId('mission-memory').count());
  console.log('panel:', JSON.stringify((await panel.innerText()).replace(/\s+/g, ' ').slice(0, 700)));
  for (const rb of await panel.getByRole('button', { name: 'Review diff' }).all()) {
    await rb.click();
    await page.waitForTimeout(1500);
    console.log('diff:', JSON.stringify((await panel.locator('pre').first().innerText()).replace(/\s+/g, ' ').slice(0, 200)));
  }
  console.log('primary memory files unchanged / no stray changes:', g('status', '--porcelain').replace(/\n/g, ' | '));
  await app.close();
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
