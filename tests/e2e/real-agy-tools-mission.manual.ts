// Manual (real CLIs, a throwaway repo): (1) Antigravity chat turns that ask for a to-do and a board drawing, checking
// TODO.md / board files and the agent:changed event; (2) a routed two-step mission (backend.txt on Claude Code,
// src/renderer/ui.css on Antigravity) that should run both steps at once, each in its own worktree, then merge both.
// Run after `npm run build`: npx tsx tests/e2e/real-agy-tools-mission.manual.ts [todo,board,mission] (default: all three)
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, type Page } from '@playwright/test';
import { cleanupTempDirs, makeTempDir } from '../fixtures/temp-dirs';

const parts = new Set((process.argv[2] ?? 'todo,board,mission').split(','));
const base = makeTempDir(join(tmpdir(), 'orbyte-rp7570-'));
const ws = join(base, 'fixture');
const g = (...a: string[]) => execFileSync('git', a, { cwd: ws, encoding: 'utf8' });
const t0 = Date.now();
const log = (...a: unknown[]) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);
const call = <T = any>(page: Page, path: string, arg?: unknown): Promise<T> =>
  page.evaluate(([c, a]) => (c as string).split('.').reduce((o: any, k) => o[k], (window as any).orbyte)(a), [path, arg] as const) as Promise<T>;

async function approveWhile(page: Page, done: () => Promise<boolean>, okPath: (p: string) => boolean, maxS = 300) {
  for (let i = 0; i < maxS / 2; i++) {
    const pend: any = await call(page, 'approvals.pending');
    for (const it of pend.data ?? []) {
      const ok = okPath(it.patch.path);
      log('approval:', it.patch.path, ok ? 'approve' : 'reject');
      await call(page, 'approvals.decide', { taskId: it.taskId, patchId: it.patch.id, decision: ok ? 'approve' : 'reject' });
    }
    if (await done()) return true;
    await new Promise((r) => setTimeout(r, 2000));
  }
  return false;
}

(async () => {
  mkdirSync(join(ws, 'src', 'renderer'), { recursive: true });
  writeFileSync(join(ws, 'README.md'), '# Fixture\n');
  writeFileSync(join(ws, 'TODO.md'), '# To-dos\n\n- [ ] existing item\n');
  writeFileSync(join(ws, 'backend.txt'), 'backend v1\n');
  writeFileSync(join(ws, 'src', 'renderer', 'ui.css'), 'body { margin: 0; }\n');
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  g('add', '.');
  g('commit', '-q', '-m', 'init');
  const env = { ...process.env, ORBYTE_USER_DATA_DIR: join(base, 'userdata'), ORBYTE_E2E_WORKSPACE: ws } as Record<string, string>;
  delete env['ELECTRON_RENDERER_URL'];
  delete env['ELECTRON_RUN_AS_NODE'];
  delete env['ORBYTE_MISSION_CONCURRENCY'];
  const app = await electron.launch({ args: ['.'], env });
  const page = await app.firstWindow();
  const open = async () => {
    await page.waitForSelector('.workbench');
    await page.waitForTimeout(1500);
    if (await page.locator('.explorer-root').count()) return; // the folder was restored after a reload
    await page.getByRole('button', { name: 'Open folder' }).click();
    await page.waitForSelector('.explorer-root');
  };
  await open();
  const agy: any = await call(page, 'providers.add', { label: 'Antigravity CLI', kind: 'agent-cli', target: JSON.stringify({ command: 'agy', mode: 'login', loginTermsAcknowledged: true }) });
  const cc: any = await call(page, 'providers.add', { label: 'Claude Code', kind: 'claude-code', target: JSON.stringify({ command: 'claude', loginTermsAcknowledged: true, model: 'haiku' }) });
  log('providers:', agy.ok, cc.ok);
  await page.reload();
  await open();
  const provs: any = await call(page, 'providers.list');
  const agyId = provs.data.find((p: any) => p.kind === 'agent-cli').id;
  const ccId = provs.data.find((p: any) => p.kind === 'claude-code').id;
  await page.evaluate(() => {
    (window as any).__changed = [];
    (window as any).orbyte.events.on('agent:changed', (e: unknown) => (window as any).__changed.push(e));
  });

  // The automatic memory draft would start one more CLI turn after each run that changed files; keep the run count small.
  await call(page, 'settings.update', { autoDraft: false });
  if (parts.has('todo') || parts.has('board')) {
    const prompts = [...(parts.has('todo') ? ["add 'test from antigravity' to my to-do"] : []), ...(parts.has('board') ? ['draw a 3-box flow on the board'] : [])];
    for (const prompt of prompts) {
      let r: any;
      for (let i = 0; i < 60; i++) {
        r = await call(page, 'tasks.run', { providerId: agyId, prompt });
        if (r.ok || r.code !== 'BUSY') break; // a follow-up job (memory draft) may still hold the slot
        await new Promise((res) => setTimeout(res, 3000));
      }
      log('run:', prompt, JSON.stringify(r).slice(0, 160));
      const id = r.data?.id;
      const settled = async () => {
        const l: any = await call(page, 'tasks.list');
        const t = l.data.find((x: any) => x.id === id);
        return !!t && ['completed', 'failed', 'cancelled'].includes(t.status);
      };
      await approveWhile(page, settled, (p) => /^TODO\.md$|\.excalidraw$/i.test(p), 300);
      const evs: any = await call(page, 'tasks.events', { taskId: id });
      for (const e of evs.data ?? []) if (/model\.response|task\.|patch|approval|error/.test(e.type)) log('  event', e.type, String(e.summary).slice(0, 300));
      const l: any = await call(page, 'tasks.list');
      log('  status:', l.data.find((x: any) => x.id === id)?.status);
    }
    log('TODO.md now:', JSON.stringify(readFileSync(join(ws, 'TODO.md'), 'utf8')));
    const boards = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], { cwd: ws, encoding: 'utf8' }).split('\n').filter((f) => /\.excalidraw$/i.test(f));
    for (const b of boards) {
      try {
        const els = (JSON.parse(readFileSync(join(ws, b), 'utf8')).elements ?? []) as Array<{ type: string; text?: string }>;
        log('  board', b, 'elements:', els.map((e) => e.type + (e.text ? `(${e.text})` : '')).join(' '));
      } catch (e) {
        log('  board', b, 'is not valid JSON:', String(e).slice(0, 100));
      }
    }
    log('board files:', boards,'| agent:changed events:', JSON.stringify(await page.evaluate(() => (window as any).__changed)));
    g('reset', '-q', '--hard');
    g('clean', '-qfd');
  }

  if (parts.has('mission')) {
    const plan = {
      title: 'parallel',
      nodes: [
        { id: 'back', title: 'Backend version', prompt: 'In backend.txt replace "backend v1" with "backend v2". Change nothing else.', ownedPaths: ['backend.txt'] },
        { id: 'ui', title: 'UI style', prompt: 'In src/renderer/ui.css add the line "h1 { color: teal; }" at the end. Change nothing else.', ownedPaths: ['src/renderer/ui.css'] },
      ],
      routing: { mode: 'by-area', frontend: { providerId: agyId }, default: { providerId: ccId } },
    };
    log('route:', JSON.stringify((await call<any>(page, 'missions.route', { plan, providerId: ccId })).data));
    const s: any = await call(page, 'missions.start', { providerId: ccId, plan });
    log('start:', JSON.stringify(s).slice(0, 200));
    const mid = s.data.missionId;
    const seen: Record<string, { running?: number; done?: number }> = {};
    let final: any;
    await approveWhile(
      page,
      async () => {
        const l: any = await call(page, 'missions.list');
        const m = l.data.find((x: any) => x.missionId === mid);
        for (const [k, n] of Object.entries<any>(m?.nodes ?? {})) {
          const r = (seen[k] ??= {});
          if (n.state === 'running' && r.running === undefined) r.running = Date.now() - t0;
          if (n.state !== 'running' && n.state !== 'pending' && r.done === undefined) r.done = Date.now() - t0;
        }
        final = m;
        return !!m && !m.running;
      },
      (p) => p === 'backend.txt' || p === 'src/renderer/ui.css',
      600,
    );
    log('node timeline (ms since start):', JSON.stringify(seen));
    log('final nodes:', JSON.stringify(final?.nodes));
    const wts = g('worktree', 'list');
    log('worktrees:\n' + wts);
    for (const n of ['back', 'ui']) {
      const rv: any = await call(page, 'missions.review', { missionId: mid, nodeId: n });
      log('review', n, JSON.stringify(rv.data?.changed ?? rv).slice(0, 200));
    }
    for (const n of ['back', 'ui']) log('apply', n, JSON.stringify(await call(page, 'missions.apply', { missionId: mid, nodeId: n })));
    log('primary backend.txt:', JSON.stringify(readFileSync(join(ws, 'backend.txt'), 'utf8')), '| ui.css:', JSON.stringify(readFileSync(join(ws, 'src/renderer/ui.css'), 'utf8')));
    log('primary status:', JSON.stringify(g('status', '--porcelain')));
    log('discard:', JSON.stringify(await call(page, 'missions.discard', { missionId: mid })));
  }
  await app.close();
  cleanupTempDirs();
})().catch((e) => {
  console.error('FAIL', e);
  process.exit(1);
});
