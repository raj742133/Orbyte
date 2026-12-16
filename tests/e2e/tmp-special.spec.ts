// README showcase capture (temporary, not committed): stages a demo project and records screens of the Rust app.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron as electron, expect, test, type Page } from '@playwright/test';
import { drawFlow } from '../fixtures/boards';

const ROOT = resolve(__dirname, '../..');
const SHOW = join(ROOT, 'rust/target/showcase');
const HQ = join(SHOW, 'hq');
const FRAMES = join(HQ, 'frames');
const OUT = HQ;
const WS = join(SHOW, 'acme-shop');
const PORT = 5187;

const CART_BEFORE = `import { priceOf, type Product } from './products';

export interface Line {
  product: Product;
  qty: number;
}

/** Sum of every line, in cents. */
export function subtotal(lines: Line[]): number {
  return lines.reduce((sum, l) => sum + priceOf(l.product) * l.qty, 0);
}

export function total(lines: Line[]): number {
  return subtotal(lines);
}
`;
const CART_AFTER = `import { priceOf, type Product } from './products';

export interface Line {
  product: Product;
  qty: number;
}

/** Orders at or above this subtotal (in cents) get the discount. */
export const DISCOUNT_FROM = 100_00;
export const DISCOUNT_RATE = 0.1;

/** Sum of every line, in cents. */
export function subtotal(lines: Line[]): number {
  return lines.reduce((sum, l) => sum + priceOf(l.product) * l.qty, 0);
}

/** 10% off orders of $100 or more, rounded to the cent. */
export function discount(lines: Line[]): number {
  const s = subtotal(lines);
  return s >= DISCOUNT_FROM ? Math.round(s * DISCOUNT_RATE) : 0;
}

export function total(lines: Line[]): number {
  return subtotal(lines) - discount(lines);
}
`;

const STORE = `<!doctype html><html><head><meta charset=utf-8><title>Acme Shop</title><style>
*{box-sizing:border-box}body{margin:0;font-family:Segoe UI,system-ui,sans-serif;background:#f6f3ee;color:#1e1b16}
header{display:flex;align-items:center;gap:12px;padding:18px 32px;background:#1e1b16;color:#fff}
header b{font-size:20px}header nav{margin-left:auto;display:flex;gap:20px;font-size:14px;opacity:.85}
.hero{padding:40px 32px 24px}.hero h1{margin:0 0 6px;font-size:34px}.hero p{margin:0;color:#625d55}
.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:18px;padding:12px 32px 32px}
.card{background:#fff;border-radius:16px;padding:16px;box-shadow:0 10px 24px -16px rgba(70,55,30,.45)}
.ph{height:120px;border-radius:12px;margin-bottom:12px}.card h3{margin:0 0 4px;font-size:16px}
.row{display:flex;align-items:center;justify-content:space-between;margin-top:10px}
.price{font-weight:700}.btn{background:#185bc5;color:#fff;border:0;border-radius:999px;padding:8px 14px;font-weight:600}
.badge{display:inline-block;background:#e6f0ff;color:#185bc5;border-radius:999px;padding:4px 10px;font-size:12px;font-weight:600;margin-top:12px}
</style></head><body>
<header><b>â—Ž Acme Shop</b><nav><span>Shop</span><span>Deals</span><span>Cart (2)</span></nav></header>
<section class=hero><h1>Spring collection</h1><p>Hand-made goods, shipped from our workshop.</p><span class=badge>10% off orders over $100</span></section>
<section class=grid>
<div class=card><div class=ph style="background:linear-gradient(135deg,#ffd7a8,#ff9f6b)"></div><h3>Ceramic mug</h3><small>Stoneware, 350 ml</small><div class=row><span class=price>$24</span><button class=btn>Add</button></div></div>
<div class=card><div class=ph style="background:linear-gradient(135deg,#b9e4c9,#5fb98a)"></div><h3>Linen tote</h3><small>Natural linen</small><div class=row><span class=price>$38</span><button class=btn>Add</button></div></div>
<div class=card><div class=ph style="background:linear-gradient(135deg,#c9d6ff,#7d93ff)"></div><h3>Walnut tray</h3><small>Oiled walnut</small><div class=row><span class=price>$56</span><button class=btn>Add</button></div></div>
</section><script>console.log('Acme Shop ready')</script></body></html>`;

function git(...a: string[]) {
  execFileSync('git', ['-c', 'user.name=Acme Dev', '-c', 'user.email=dev@acme.invalid', ...a], { cwd: WS });
}

function makeDemo() {
  rmSync(WS, { recursive: true, force: true });
  mkdirSync(join(WS, 'src'), { recursive: true });
  mkdirSync(join(WS, 'drawings'), { recursive: true });
  writeFileSync(join(WS, 'package.json'), JSON.stringify({ name: 'acme-shop', private: true, scripts: { dev: 'node server.js', test: 'vitest run' } }, null, 2) + '\n');
  writeFileSync(join(WS, 'server.js'), `const http = require('http');\nconst page = ${JSON.stringify(STORE)};\nhttp.createServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end(page); }).listen(${PORT}, '127.0.0.1', () => console.log('Local: http://127.0.0.1:${PORT}/'));\n`);
  writeFileSync(join(WS, 'README.md'), '# Acme Shop\n\nThe storefront and cart for Acme. `npm run dev` serves it on port 5187.\n');
  writeFileSync(join(WS, 'src/products.ts'), `export interface Product {\n  id: string;\n  name: string;\n  cents: number;\n}\n\nexport const priceOf = (p: Product): number => p.cents;\n\nexport const CATALOG: Product[] = [\n  { id: 'mug', name: 'Ceramic mug', cents: 2400 },\n  { id: 'tote', name: 'Linen tote', cents: 3800 },\n  { id: 'tray', name: 'Walnut tray', cents: 5600 },\n];\n`);
  writeFileSync(join(WS, 'src/cart.ts'), CART_BEFORE);
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-q', '-m', 'Storefront and catalog');
  writeFileSync(join(WS, 'src/checkout.ts'), `import { total, type Line } from './cart';\n\nexport function checkout(lines: Line[]): { cents: number; items: number } {\n  return { cents: total(lines), items: lines.reduce((n, l) => n + l.qty, 0) };\n}\n`);
  git('add', '.');
  git('commit', '-q', '-m', 'Checkout totals');
  writeFileSync(join(WS, 'src/cart.test.ts'), `import { expect, test } from 'vitest';\nimport { total } from './cart';\nimport { CATALOG } from './products';\n\ntest('total adds every line', () => {\n  expect(total([{ product: CATALOG[0]!, qty: 2 }])).toBe(4800);\n});\n`);
  git('add', '.');
  git('commit', '-q', '-m', 'Cart tests');
  writeFileSync(join(WS, 'drawings/checkout-flow.excalidraw'), drawFlow(null, 'flowchart LR; A[Browse] --> B[Add to cart]; B --> C{Over $100?}; C -->|yes| D[10% off]; C -->|no| E[Full price]; D --> F[Checkout]; E --> F'));
}

const diffText = (): string => {
  const a = join(SHOW, 'cart.before.ts');
  const b = join(SHOW, 'cart.after.ts');
  writeFileSync(a, CART_BEFORE);
  writeFileSync(b, CART_AFTER);
  try {
    execFileSync('git', ['diff', '--no-index', '-U1000', a, b]);
    return '';
  } catch (e) {
    const out = String((e as { stdout: Buffer }).stdout);
    return out.replace(/a\/.*cart\.before\.ts/g, 'a/src/cart.ts').replace(/b\/.*cart\.after\.ts/g, 'b/src/cart.ts');
  }
};

const capWin = (title: string, file: string) =>
  execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(SHOW, 'capwin.ps1'), title, file]);


// 2x capture through CDP so the shots stay sharp on high-density screens.
async function shot(page: Page, path: string) {
  const cdp = await page.context().newCDPSession(page);
  const m = await cdp.send('Page.getLayoutMetrics');
  const w = Math.round(m.cssVisualViewport.clientWidth), h = Math.round(m.cssVisualViewport.clientHeight);
  const r = await cdp.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: w, height: h, scale: 2 }, captureBeyondViewport: false });
  writeFileSync(path, Buffer.from(r.data, 'base64'));
  await cdp.detach();
}

let n = 0;
async function frame(page: Page, set: string) {
  mkdirSync(join(FRAMES, set), { recursive: true });
  await shot(page, join(FRAMES, set, `${String(n++).padStart(3, '0')}.png`));
}

test('special features', async () => {
  test.setTimeout(400_000);
  mkdirSync(HQ, { recursive: true });
  makeDemo();
  rmSync(FRAMES, { recursive: true, force: true });
  const diff = diffText();
  const app = await electron.launch({ args: ['.'], env: { ...process.env, ORBYTE_USER_DATA_DIR: mkdtempSync(join(tmpdir(), 'orbyte-show-')), ORBYTE_E2E_WORKSPACE: WS } });
  const page = await app.firstWindow();
  page.setDefaultTimeout(15_000);
  await page.waitForSelector('.workbench');
  await app.evaluate(({ ipcMain }, d) => {
    const ev = (id: string, type: string, payload: object, t: number) => ({ id, schemaVersion: 1, taskId: 'task-1', agentId: 'a', timestamp: t, type, summary: type, redactedPayloadJson: JSON.stringify(payload) });
    const task = { id: 'task-1', workspaceId: 'w1', mode: 'approval-first', status: 'completed', title: 'Add a 10% discount over $100', createdAt: 1, updatedAt: 2 };
    const answer = [
      "I added the discount in `src/cart.ts`:",
      '',
      '- `discount()` takes **10% off** when the subtotal reaches **$100**, rounded to the cent.',
      '- `total()` now subtracts it, so `checkout()` picks it up with no other change.',
      '',
      '```ts',
      'export function discount(lines: Line[]): number {',
      '  const s = subtotal(lines);',
      '  return s >= DISCOUNT_FROM ? Math.round(s * DISCOUNT_RATE) : 0;',
      '}',
      '```',
      '',
      'The change is waiting for your review in the editor. I also suggest a test for the $100 boundary.',
    ].join('\n');
    ipcMain.removeHandler('providers:list');
    ipcMain.handle('providers:list', () => ({ ok: true, data: [{ id: '22222222-2222-4222-8222-222222222222', label: 'Claude Code', kind: 'claude-code', target: '{"command":"claude","loginTermsAcknowledged":true}', secretRefId: null, billing: 'subscription', privacy: 'cloud', latencyMs: 'unknown', enabled: true, capabilities: {}, quotaNotice: null, createdAt: 1 }] }));
    ipcMain.removeHandler('tasks:list');
    ipcMain.handle('tasks:list', () => ({ ok: true, data: [task] }));
    ipcMain.removeHandler('tasks:export');
    ipcMain.handle('tasks:export', () => ({ ok: true, data: { schemaVersion: 1, task, artifacts: [], events: [ev('e1', 'task.created', { prompt: 'Add a 10% discount for orders of $100 or more, and make checkout use it' }, 1), ev('e2', 'model.response', { type: 'final', message: answer, ops: [] }, 2)] } }));
    ipcMain.removeHandler('approvals:preview');
    ipcMain.handle('approvals:preview', () => ({ ok: true, data: { path: 'src/cart.ts', base: d.before, proposed: d.after, diff: d.diff } }));
  }, { before: CART_BEFORE, after: CART_AFTER, diff });
  console.log('STEP stubs set');
  await app.evaluate(({ ipcMain }) => {
    const t = Date.now();
    const chk = (id: string, state: string, command: string, ms: number, evidence: string, exitCode: number | null) => ({ id, state, command, exitCode, durationMs: ms, revision: 'a41c9e2', evidence });
    const run = (checks: object[], verdict: string, c: Record<string, number>, at: number, dirty: boolean) => ({ revision: 'a41c9e2', dirty, startedAt: at, checks, counts: c, verdict });
    const good = [chk('lint', 'passed', 'npm run lint', 2100, 'No problems found.', 0), chk('typecheck', 'passed', 'npm run typecheck', 5400, 'tsc: 0 errors.', 0), chk('test', 'passed', 'npm test', 7800, '14 tests passed.', 0), chk('build', 'passed', 'npm run build', 9100, 'Built in 8.9s.', 0)];
    const mixed = [chk('lint', 'passed', 'npm run lint', 2000, 'No problems found.', 0), chk('typecheck', 'passed', 'npm run typecheck', 5200, 'tsc: 0 errors.', 0), chk('test', 'failed', 'npm test', 7100, 'cart.test.ts: expected 9000, received 10000.', 1), chk('build', 'skipped', 'npm run build', 0, 'Skipped: an earlier check failed.', null)];
    ipcMain.removeHandler('proof:history');
    ipcMain.handle('proof:history', () => ({ ok: true, data: [run(good, 'passed', { passed: 4, failed: 0, skipped: 0, unverified: 0 }, t - 600_000, false), run(mixed, 'failed', { passed: 2, failed: 1, skipped: 1, unverified: 0 }, t - 7_200_000, true)] }));
    ipcMain.removeHandler('proof:shots');
    ipcMain.handle('proof:shots', () => ({ ok: true, data: [] }));
    const sha = 'a'.repeat(40);
    const sk = (name: string, description: string, enabled: boolean, tools: string[], hosts: string[], owner: string, repo: string) => ({ scope: 'machine', name, source: { owner, repo, ref: 'main', sha, path: `skills/${name}` }, description, requestedTools: tools, scripts: [], hosts, fileCount: 4, installedAt: t - 86_400_000, enabled, state: 'ok', previousSha: null });
    ipcMain.removeHandler('skills:list');
    ipcMain.handle('skills:list', () => ({ ok: true, data: { projectAvailable: true, skills: [sk('code-review', 'Review a change for correctness, security and tests before it merges.', true, ['Read', 'Grep'], [], 'acme', 'agent-skills'), sk('release-notes', 'Draft release notes from the merged pull requests since the last tag.', false, ['Read', 'Bash(git log)'], ['api.github.com'], 'acme', 'agent-skills'), sk('db-migrations', 'Write and check a reversible database migration.', false, ['Read', 'Write'], [], 'acme', 'agent-skills')] } }));
  });
  await page.reload();
  await page.waitForSelector('.workbench');
  console.log('STEP reloaded');
  await page.getByRole('button', { name: 'Open folder' }).first().click();
  await expect(page.locator('.explorer-root')).toContainText('acme-shop', { timeout: 20_000 });

  const settings = async (theme: string | null, accent: string | null) => {
    await page.getByRole('button', { name: 'Settings' }).click();
    if (theme) await page.getByRole('radio', { name: theme }).click();
    if (accent) await page.getByRole('radio', { name: accent }).click();
    await page.keyboard.press('Escape');
    await page.waitForTimeout(500);
  };
  const go = async (name: string) => {
    const b = page.getByRole('button', { name: 'Go to ' + name });
    if (await b.count()) await b.first().click();
    else {
      await page.getByRole('button', { name: 'More views' }).click();
      await page.getByRole('menuitem', { name: 'Go to ' + name }).click();
    }
    await page.waitForTimeout(1200);
  };
  const openFile = async (name: string, dir: string) => {
    await page.keyboard.press('Control+P');
    await page.keyboard.type(name);
    await expect(page.getByText(dir, { exact: true }).first()).toBeVisible({ timeout: 15_000 });
    await page.keyboard.press('Enter');
    await page.locator('.finder-backdrop').waitFor({ state: 'detached', timeout: 10_000 }).catch(() => undefined);
    await page.waitForTimeout(800);
  };

  console.log('STEP folder open');
  await page.keyboard.press('Escape');
  await settings('dark', 'blue');
  // Missions + Proof Mode
  await go('Missions');
  const plan = { title: 'Add a 10% discount over $100', nodes: [
    { id: 'logic', title: 'Add the discount to cart.ts', prompt: 'Add discount(): 10% off when the subtotal reaches $100.', ownedPaths: ['src/cart.ts'] },
    { id: 'tests', title: 'Test the $100 boundary', prompt: 'Add tests for $99.99, $100 and $100.01.', ownedPaths: ['src/cart.test.ts'], dependsOn: ['logic'] },
    { id: 'docs', title: 'Update the README', prompt: 'Mention the discount.', ownedPaths: ['README.md'] },
  ] };
  const panel = page.getByRole('region', { name: 'Mission Control' });
  await panel.getByLabel('Mission plan (JSON)').fill(JSON.stringify(plan, null, 2));
  await panel.getByRole('button', { name: 'Check plan' }).click();
  await panel.getByLabel('Mission plan (JSON)').evaluate((el: HTMLTextAreaElement) => { el.scrollTop = 0; });
  await page.waitForTimeout(1200);
  await shot(page, join(OUT, 'special-missions.png'));
  console.log('STEP missions done');
  await app.close();
});
