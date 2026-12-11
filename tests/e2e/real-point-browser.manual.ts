// Manual (real CLIs, throwaway project, one short turn each): the agent's pointer while a page is open in the built-in
// browser. A local 127.0.0.1 page is loaded so the native browser view is on screen, then the agent is asked to point at
// the Board button (Claude Code: point_at MCP tool; Antigravity: the [[point:id]] marker). Records the ui:point event, the
// ring, whether the ring/arrow overlaps the page area, and the native view's visibility over time (it must step aside
// while the pointer covers it and come back after ~3 s).
// Run after `npm run build`: npx tsx tests/e2e/real-point-browser.manual.ts [claude,agy] [shots dir]
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, type Page } from '@playwright/test';
import { cleanupTempDirs, makeTempDir } from '../fixtures/temp-dirs';

const parts = new Set((process.argv[2] ?? 'claude,agy').split(','));
const shots = process.argv[3] ?? tmpdir();
mkdirSync(shots, { recursive: true });
const model = process.env['ORBYTE_REAL_MODEL'] ?? 'haiku';
const t0 = Date.now();
const log = (...a: unknown[]) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);
let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  if (!ok) failures++;
  log(ok ? 'PASS' : 'FAIL', name, detail);
};
const call = <T = any>(page: Page, path: string, arg?: unknown): Promise<T> =>
  page.evaluate(([c, a]) => (c as string).split('.').reduce((o: any, k) => o[k], (window as any).orbyte)(a), [path, arg] as const) as Promise<T>;

(async () => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<title>Pointer Test Page</title><body style="background:#fde68a;font:24px sans-serif"><h1>A page in the built-in browser</h1></body>');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const base = makeTempDir(join(tmpdir(), 'orbyte-rpoint-'));
  const ws = join(base, 'fixture');
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, 'README.md'), '# Fixture\n');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: ws });
  const env = { ...process.env, ORBYTE_USER_DATA_DIR: join(base, 'userdata'), ORBYTE_E2E_WORKSPACE: ws } as Record<string, string>;
  delete env['ELECTRON_RENDERER_URL'];
  delete env['ELECTRON_RUN_AS_NODE'];
  const app = await electron.launch({ args: ['.'], env });
  try {
    const page = await app.firstWindow();
    const open = async () => {
      await page.waitForSelector('.workbench');
      await page.waitForTimeout(1500);
      if (!(await page.locator('.explorer-root').count())) await page.getByRole('button', { name: 'Open folder' }).first().click();
      await page.waitForSelector('.explorer-root');
    };
    await open();
    if (parts.has('claude')) log('add cc:', (await call(page, 'providers.add', { label: 'Claude Code', kind: 'claude-code', target: JSON.stringify({ command: 'claude', loginTermsAcknowledged: true, model }) })).ok);
    if (parts.has('agy')) log('add agy:', (await call(page, 'providers.add', { label: 'Antigravity CLI', kind: 'agent-cli', target: JSON.stringify({ command: 'agy', mode: 'login', loginTermsAcknowledged: true }) })).ok);
    await call(page, 'settings.update', { autoDraft: false });
    await page.reload();
    await open();
    const provs: any = await call(page, 'providers.list');

    await page.getByRole('button', { name: 'Go to Browser' }).click();
    const address = page.getByLabel('Browser address or search');
    await address.fill(origin.replace('http://', ''));
    await address.press('Enter');
    await page.getByRole('tab', { name: 'Pointer Test Page' }).waitFor({ timeout: 15_000 });
    const view = () =>
      app.evaluate(({ BrowserWindow }) => {
        const w = BrowserWindow.getAllWindows().find((x) => !x.getParentWindow())!;
        const c = (w.contentView.children as unknown as Array<{ getVisible(): boolean; getBounds(): { x: number; y: number; width: number; height: number }; webContents: { getURL(): string } }>).find((x) => x.webContents.getURL().startsWith('http://127.0.0.1'));
        return c ? { visible: c.getVisible(), bounds: c.getBounds() } : null;
      });
    for (let i = 0; i < 40 && !(await view())?.visible; i++) await page.waitForTimeout(250);
    log('browser view before:', JSON.stringify(await view()));

    for (const kind of ['claude-code', 'agent-cli'] as const) {
      if ((kind === 'claude-code' && !parts.has('claude')) || (kind === 'agent-cli' && !parts.has('agy'))) continue;
      const tag = kind === 'claude-code' ? 'claude' : 'agy';
      const pid = provs.data.find((p: any) => p.kind === kind)?.id;
      await page.evaluate(() => {
        (window as any).__pt = [];
        (window as any).__offPt?.();
        (window as any).__offPt = (window as any).orbyte.events.on('ui:point', (e: unknown) => (window as any).__pt.push({ at: Date.now(), e }));
      });
      const r: any = await call(page, 'tasks.run', { providerId: pid, prompt: 'Point at the Board button in Orbyte’s window. Then reply in one short sentence.' });
      log(tag, 'run:', JSON.stringify(r).slice(0, 160));
      const id = r.data?.id;
      // Sample the pointer and the native view every 150 ms while the run goes and for 6 s after the first ui:point.
      const timeline: Array<{ t: number; pointer: string | null; box: string | null; viewVisible: boolean | undefined }> = [];
      let status = '';
      let firstPoint = 0;
      let shot = false;
      for (let i = 0; i < 1200; i++) {
        const pts = (await page.evaluate(() => (window as any).__pt)) as Array<{ at: number }>;
        if (pts.length && !firstPoint) firstPoint = Date.now();
        const p = page.getByTestId('pointer');
        const target = (await p.count()) ? await p.getAttribute('data-target') : null;
        const pbox = target ? await p.getAttribute('data-pointer-box') : null;
        const v = await view();
        timeline.push({ t: Date.now(), pointer: target, box: pbox, viewVisible: v?.visible });
        if (target && !shot) {
          shot = true;
          await page.screenshot({ path: join(shots, `point-${tag}-ring.png`) });
        }
        if (i % 10 === 0) {
          const l: any = await call(page, 'tasks.list');
          status = l.data.find((x: any) => x.id === id)?.status ?? '';
        }
        const done = ['completed', 'failed', 'cancelled'].includes(status);
        if (done && (!firstPoint || Date.now() - firstPoint > 6500)) break;
        await page.waitForTimeout(150);
      }
      await page.screenshot({ path: join(shots, `point-${tag}-after.png`) });
      const pts = (await page.evaluate(() => (window as any).__pt)) as Array<{ e: any }>;
      log(tag, 'status:', status);
      log(tag, 'ui:point events:', JSON.stringify(pts.map((x) => x.e)));
      const evs: any = await call(page, 'tasks.events', { taskId: id });
      log(tag, 'reply:', (evs.data ?? []).filter((e: any) => e.type === 'model.response').map((e: any) => String(e.summary ?? '').replace(/\s+/g, ' ').slice(0, 200)).join(' | '));
      check(`${tag}: ui:point event for board-tab`, pts.some((x) => x.e?.target === 'board-tab'), JSON.stringify(pts.map((x) => x.e?.target)));
      const withRing = timeline.filter((x) => x.pointer);
      check(`${tag}: ring visible`, withRing.length > 0, withRing[0] ? `box ${withRing[0].box}` : '');
      const vb = (await view())?.bounds;
      const overlaps = withRing.some((x) => {
        const [l, t, w, h] = (x.box ?? '0,0,0,0').split(',').map(Number);
        return !!vb && l! < vb.x + vb.width && l! + w! > vb.x && t! < vb.y + vb.height && t! + h! > vb.y;
      });
      log(tag, 'browser view bounds:', JSON.stringify(vb), '| ring box overlaps the page area:', overlaps, '(the arrow and label can overlap even when the ring does not)');
      const hidWhileRing = withRing.some((x) => x.viewVisible === false);
      const ringGone = timeline.findIndex((x, i) => i > 0 && !x.pointer && timeline[i - 1]!.pointer);
      const ringMs = withRing.length ? withRing.at(-1)!.t - withRing[0]!.t : 0;
      log(tag, `ring on screen for ~${ringMs} ms; view hidden while ring up: ${hidWhileRing}; view visible at end: ${(await view())?.visible}`);
      log(tag, 'timeline (pointer/viewVisible changes):', JSON.stringify(timeline.filter((x, i) => i === 0 || x.pointer !== timeline[i - 1]!.pointer || x.viewVisible !== timeline[i - 1]!.viewVisible).map((x) => ({ dt: x.t - timeline[0]!.t, pointer: x.pointer, view: x.viewVisible }))));
      check(`${tag}: native view stepped aside while the pointer covered the page`, hidWhileRing, overlaps ? '' : 'ring box did not overlap; see arrow/label');
      check(`${tag}: ring gone after ~3 s and view restored`, ringGone > 0 && (await view())?.visible === true);
    }
  } finally {
    await app.close();
    await new Promise((r) => server.close(r));
    cleanupTempDirs();
  }
  log(failures ? `${failures} check(s) failed` : 'all checks passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error('FAIL', e);
  process.exit(1);
});
