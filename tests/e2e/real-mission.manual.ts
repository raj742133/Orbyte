// Manual: real claude CLI drives a mission in a THROWAWAY repo; then the app is killed mid-run and relaunched to check recovery.
// Native confirms are bypassed only because ORBYTE_E2E_WORKSPACE is set on an unpackaged build.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import { makeTempDir } from '../fixtures/temp-dirs';

const base = makeTempDir(join(tmpdir(), 'orbyte-realmission-'));
const ws = join(base, 'fixture');
const ud = join(base, 'userdata');
const g = (...a: string[]) => execFileSync('git', a, { cwd: ws, encoding: 'utf8' });
const api = <T>(page: Page, call: string, arg?: unknown): Promise<T> => page.evaluate(([c, a]) => (c as string).split('.').reduce((o: any, k) => o[k], (window as any).orbyte)(a), [call, arg] as const) as Promise<T>;

async function launch(): Promise<{ app: ElectronApplication; page: Page }> {
  const env = { ...process.env, ORBYTE_USER_DATA_DIR: ud, ORBYTE_E2E_WORKSPACE: ws } as Record<string, string>;
  delete env['ELECTRON_RENDERER_URL'];
  delete env['ELECTRON_RUN_AS_NODE'];
  const app = await electron.launch({ args: ['.'], env });
  const page = await app.firstWindow();
  await page.waitForSelector('.workbench');
  await page.getByRole('button', { name: 'Open folder' }).click();
  await page.waitForSelector('.explorer-root');
  return { app, page };
}
const plan = (id: string) => ({ title: 'real', nodes: [{ id, title: 'Add a line', prompt: 'Append one line "Mission was here." to the end of README.md. Change nothing else.', ownedPaths: ['README.md'] }] });

(async () => {
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, 'README.md'), '# Fixture\n');
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  g('add', '.');
  g('commit', '-q', '-m', 'init');
  const head = g('rev-parse', 'HEAD');
  let { app, page } = await launch();
  const added: any = await page.evaluate(() => (window as any).orbyte.providers.add({ label: 'Claude Code', kind: 'claude-code', target: JSON.stringify({ command: 'claude', loginTermsAcknowledged: true }) }));
  console.log('provider:', added.ok);
  await page.reload();
  await page.waitForSelector('.workbench');
  await page.getByRole('button', { name: 'Open folder' }).click();
  await page.waitForSelector('.explorer-root');
  const provs: any = await page.evaluate(() => (window as any).orbyte.providers.list());
  const providerId = provs.data.find((p: any) => p.kind === 'claude-code').id;

  // 1) full run, review, merge
  const s1: any = await page.evaluate(([p, pl]) => (window as any).orbyte.missions.start({ providerId: p, plan: pl }), [providerId, plan('add')] as const);
  console.log('start:', JSON.stringify(s1).slice(0, 200));
  const mid = s1.data.missionId;
  for (let i = 0; i < 60; i++) {
    const l: any = await page.evaluate(() => (window as any).orbyte.missions.list());
    const m = l.data.find((x: any) => x.missionId === mid);
    if (m && !m.running) { console.log('node:', JSON.stringify(m.nodes)); break; }
    const pend: any = await page.evaluate(() => (window as any).orbyte.approvals.pending());
    for (const it of pend.data ?? []) { console.log('pending approval:', it.patch.path); console.log('decide:', JSON.stringify(await page.evaluate(([t, pid]) => (window as any).orbyte.approvals.decide({ taskId: t, patchId: pid, decision: 'approve' }), [it.taskId, it.patch.id] as const))); }
    if (i % 10 === 9) { console.log('poll', JSON.stringify(l.data)); const t: any = await page.evaluate(() => (window as any).orbyte.tasks.list());  }
    await new Promise((r) => setTimeout(r, 2000));
  }
  console.log('primary HEAD unchanged:', g('rev-parse', 'HEAD') === head, '| primary clean:', g('status', '--porcelain') === '');
  const rev: any = await page.evaluate(([m]) => (window as any).orbyte.missions.review({ missionId: m, nodeId: 'add' }), [mid] as const);
  console.log('review changed:', JSON.stringify(rev.data?.changed ?? rev));
  const ap: any = await page.evaluate(([m]) => (window as any).orbyte.missions.apply({ missionId: m, nodeId: 'add' }), [mid] as const);
  console.log('apply:', JSON.stringify(ap), '| README:', JSON.stringify(readFileSync(join(ws, 'README.md'), 'utf8')), '| HEAD unchanged:', g('rev-parse', 'HEAD') === head);
  g('checkout', '--', '.'); g('reset', '-q', '--hard'); 

  // 2) kill mid-run, relaunch, recover
  const s2: any = await page.evaluate(([p, pl]) => (window as any).orbyte.missions.start({ providerId: p, plan: pl }), [providerId, plan('crash')] as const);
  const mid2 = s2.data.missionId;
  await new Promise((r) => setTimeout(r, 6000));
  const pid = app.process().pid!;
  try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F']); } catch { /* already gone */ }
  await new Promise((r) => setTimeout(r, 2000));
  ({ app, page } = await launch());
  const l2: any = await page.evaluate(() => (window as any).orbyte.missions.list());
  console.log('after kill+relaunch:', JSON.stringify(l2.data.map((m: any) => ({ id: m.missionId, running: m.running, nodes: m.nodes }))));
  console.log('crash mission present:', l2.data.some((m: any) => m.missionId === mid2), '| primary clean:', g('status', '--porcelain') === '');
  await app.close();
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
