// Manual (real CLIs, throwaway repo, few short turns): per provider (claude | agy)
//  (a) "draw a 3-box flow on the board" typed in the composer: the Board opens, draws in step by step, then fits;
//  (b) while that run is in progress, screenshots of the status bar and the "Agents (N)" title-bar button;
//  (c) Fork from here (hover action) + one follow-up in the fork, and one automatic compaction (threshold forced to 1%)
//      + one follow-up; both must answer with the earlier content.
// Run after `npm run build`: npx tsx tests/e2e/real-r9.manual.ts <claude|agy> <shots dir>
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, type Page } from '@playwright/test';
import { makeTempDir } from '../fixtures/temp-dirs';

const which = (process.argv[2] ?? 'claude') as 'claude' | 'agy';
const shots = process.argv[3] ?? tmpdir();
mkdirSync(shots, { recursive: true });
const base = makeTempDir(join(tmpdir(), 'orbyte-r9-'));
const ws = join(base, 'fixture');
const t0 = Date.now();
const log = (...a: unknown[]) => console.log(`[${which} ${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);
const call = <T = any>(page: Page, path: string, arg?: unknown): Promise<T> =>
  page.evaluate(([c, a]) => (c as string).split('.').reduce((o: any, k) => o[k], (window as any).orbyte)(a), [path, arg] as const) as Promise<T>;
const OPEN = ['queued', 'running', 'awaiting-approval'];
const shot = (page: Page, name: string, sel?: string) => (sel ? page.locator(sel).first() : page).screenshot({ path: join(shots, `${which}-${name}.png`) }).then(() => log('shot', `${which}-${name}.png`)).catch((e) => log('shot failed', name, String(e).slice(0, 120)));

/** Waits until a run has been seen in progress (or 20s passed without one) and then nothing is running any more. */
async function settle(page: Page, maxS = 300, onTick?: (i: number) => Promise<void>) {
  let seen = false;
  for (let i = 0; i < maxS; i++) {
    const pend: any = await call(page, 'approvals.pending');
    for (const it of pend.data ?? []) {
      const ok = /\.excalidraw$/i.test(it.patch.path);
      log('approval:', it.patch.path, ok ? 'approve' : 'reject');
      await call(page, 'approvals.decide', { taskId: it.taskId, patchId: it.patch.id, decision: ok ? 'approve' : 'reject' });
    }
    await onTick?.(i);
    const list: any = await call(page, 'tasks.list');
    const busy = list.data.some((t: any) => OPEN.includes(t.status));
    if (busy) seen = true;
    else if (seen || i >= 20) return seen;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}
const replies = async (page: Page, taskId: string) => ((await call(page, 'tasks.events', { taskId })).data as any[]).filter((e) => e.type === 'model.response').map((e) => JSON.parse(e.redactedPayloadJson).message as string);
const types = async (page: Page, taskId: string) => ((await call(page, 'tasks.events', { taskId })).data as any[]).map((e) => e.type as string);
const newest = async (page: Page) => ((await call(page, 'tasks.list')).data as any[]).sort((a, b) => b.createdAt - a.createdAt)[0];
async function send(page: Page, text: string) {
  await page.locator('#asst-prompt:visible').first().fill(text);
  await page.locator('#asst-prompt:visible').first().press('Enter');
}

(async () => {
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, 'README.md'), '# Fixture\n');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: ws });
  const env = { ...process.env, ORBYTE_USER_DATA_DIR: join(base, 'userdata'), ORBYTE_E2E_WORKSPACE: ws } as Record<string, string>;
  delete env['ELECTRON_RENDERER_URL'];
  delete env['ELECTRON_RUN_AS_NODE'];
  // R9_APP_DIR: a snapshot of the build (package.json + out/ + a node_modules junction), so a rebuild running in
  // parallel cannot swap the renderer chunks under the running app.
  const app = await electron.launch({ args: [process.env['R9_APP_DIR'] ?? '.'], env });
  const page = await app.firstWindow();
  await page.setViewportSize?.({ width: 1500, height: 900 }).catch(() => undefined);
  page.on('pageerror', (e) => log('PAGE ERROR:', String(e).slice(0, 600)));
  page.on('console', (m) => m.type() === 'error' && log('console error:', m.text().slice(0, 400)));
  const open = async () => {
    await page.waitForSelector('.workbench');
    await page.waitForTimeout(1500);
    if (await page.locator('.explorer-root').count()) return;
    await page.getByRole('button', { name: 'Open folder' }).click();
    await page.waitForSelector('.explorer-root');
  };
  await open();
  const target = which === 'claude' ? { label: 'Claude Code', kind: 'claude-code', target: JSON.stringify({ command: 'claude', loginTermsAcknowledged: true, model: 'haiku' }) } : { label: 'Antigravity CLI', kind: 'agent-cli', target: JSON.stringify({ command: 'agy', mode: 'login', loginTermsAcknowledged: true }) };
  log('provider add:', (await call(page, 'providers.add', target)).ok);
  await call(page, 'settings.update', { autoDraft: false, autoCompact: false });
  await page.reload();
  await open();
  await page.getByRole('button', { name: 'Go to Assistant' }).click();

  // (a) + (b): the board turn, typed in the composer.
  await send(page, 'Draw a 3-box flow on the board (a new board file drawings/flow.excalidraw): Idea -> Build -> Ship, connected by arrows. Do it now, keep it small.');
  let tookRunShots = false;
  let sawReveal = false;
  const ok = await settle(page, 300, async (i) => {
    if (!tookRunShots && i >= 3) {
      tookRunShots = true;
      await shot(page, 'run-statusbar', '.statusbar');
      const agents = page.getByText(/Agents \(\d+\)/).first();
      log('agents button:', (await agents.count()) ? await agents.innerText() : 'not found');
      await agents.screenshot({ path: join(shots, `${which}-run-agents-button.png`) }).catch(() => log('agents button shot failed'));
      await shot(page, 'run-window');
    }
    if (!sawReveal && (await page.locator('[data-testid="excalidraw-host"][data-revealing]').count())) {
      sawReveal = true;
      log('board is drawing in, shown =', await page.locator('[data-testid="excalidraw-host"]').first().getAttribute('data-shown'));
      await shot(page, 'board-drawing-in');
    }
  });
  log('board turn settled:', ok);
  await page.waitForTimeout(2500);
  const host = page.locator('[data-testid="excalidraw-host"]:visible').first();
  const attr = (n: string) => host.getAttribute(n, { timeout: 2000 }).catch(() => null);
  log('board host visible:', await host.isVisible().catch(() => false), 'shown:', await attr('data-shown'), 'fits:', await attr('data-fits'), 'saw reveal frames:', sawReveal);
  await shot(page, 'board-fitted');
  const boardChat = await newest(page);
  log('board chat reply:', (await replies(page, boardChat.id)).at(-1)?.slice(0, 200));
  try {
    const { readdirSync, readFileSync } = await import('node:fs');
    for (const f of readdirSync(join(ws, 'drawings'))) {
      const els = (JSON.parse(readFileSync(join(ws, 'drawings', f), 'utf8')).elements ?? []) as { type: string; text?: string }[];
      log('board file', f, 'elements:', els.map((e) => e.type + (e.text ? `(${e.text})` : '')).join(' '));
    }
  } catch (e) {
    log('board file not readable:', String(e).slice(0, 200));
  }
  if (process.argv[4] === 'board') {
    await app.close();
    return;
  }

  // (c) Fork from here: a fresh chat, one short turn, fork at the reply, one follow-up in the fork.
  await page.getByRole('button', { name: 'Go to Assistant' }).click();
  await page.getByRole('button', { name: 'New Chat', exact: true }).first().click();
  await send(page, 'Remember this codename: BLUEFIN. Reply with just: OK.');
  await settle(page, 240);
  const chat = await newest(page);
  log('chat 1 reply:', (await replies(page, chat.id)).at(-1));
  const msg = page.locator('.msg-assistant:visible').last();
  await msg.hover();
  await msg.getByRole('button', { name: 'Fork from here' }).click();
  await page.waitForTimeout(1500);
  const fork = await newest(page);
  log('fork:', fork.title, fork.id !== chat.id);
  await send(page, 'What codename did I give you? Answer with the codename only.');
  await settle(page, 240);
  const forkReplies = await replies(page, fork.id);
  const forkTypes = await types(page, fork.id);
  log('FORK answer:', forkReplies.at(-1), '| has BLUEFIN:', /BLUEFIN/i.test(forkReplies.at(-1) ?? ''), '| fork.resumed (native --fork-session):', forkTypes.includes('fork.resumed'));
  await shot(page, 'fork-answer', '.asst');

  // Compaction: threshold forced to 1%, then a follow-up in the original chat.
  const runs = ((await call(page, 'tasks.events', { taskId: chat.id })).data as any[]).filter((e) => e.type === 'provider.run').map((e) => JSON.parse(e.redactedPayloadJson));
  log('chat 1 last run usage:', JSON.stringify({ contextUsed: runs.at(-1)?.contextUsed, inputUsed: runs.at(-1)?.inputUsed, contextWindow: runs.at(-1)?.contextWindow, model: runs.at(-1)?.model }));
  await call(page, 'settings.update', { autoCompact: true, compactAt: 1 });
  await page.getByRole('button', { name: 'Chat history' }).first().click();
  await page.locator('.hist-menu').getByText(chat.title, { exact: false }).first().click();
  await page.waitForTimeout(800);
  await send(page, 'Again: what codename did I give you? Answer with the codename only.');
  await settle(page, 300);
  let evs = (await call(page, 'tasks.events', { taskId: chat.id })).data as any[];
  let comp = evs.filter((e) => e.type === 'context.compacted').map((e) => JSON.parse(e.redactedPayloadJson));
  log('auto compaction events:', comp.length, comp[0] ? `covered ${comp[0].covered}, used ${comp[0].used}/${comp[0].window}` : '', '| failed:', evs.filter((e) => e.type === 'context.compact-failed').map((e) => e.summary));
  if (!comp.length) {
    log('auto threshold not reached; using Compact now');
    const prov: any = (await call(page, 'providers.list')).data[0];
    log('compact now:', JSON.stringify(await call(page, 'tasks.compact', { taskId: chat.id, providerId: prov.id })));
    await send(page, 'One more time: the codename only.');
    await settle(page, 240);
    evs = (await call(page, 'tasks.events', { taskId: chat.id })).data as any[];
    comp = evs.filter((e) => e.type === 'context.compacted').map((e) => JSON.parse(e.redactedPayloadJson));
  }
  if (comp[0]) log('SUMMARY:', String(comp[0].summary).slice(0, 300));
  const after = await replies(page, chat.id);
  log('COMPACTED answer:', after.at(-1), '| has BLUEFIN:', /BLUEFIN/i.test(after.at(-1) ?? ''));
  await page.reload();
  await open();
  await page.getByRole('button', { name: 'Go to Assistant' }).click();
  await page.getByRole('button', { name: 'Chat history' }).first().click();
  await page.locator('.hist-menu').getByText(chat.title, { exact: false }).first().click();
  await page.waitForTimeout(1500);
  const div = page.getByTestId('compact-divider').first();
  if (await div.count()) {
    await div.locator('summary').click();
    log('divider:', (await div.locator('summary').innerText()).replace(/\s+/g, ' '));
  } else log('divider: not shown');
  await shot(page, 'compacted-chat', '.asst');
  await app.close();
  log('done');
})().catch((e) => {
  console.error('FAIL', e);
  process.exit(1);
});
