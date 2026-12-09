// IDE bridge accept-then-follow in the built app: a fake Claude Code client connects with the lock file's token (the
// lock dir is inside the test's user-data dir, never ~/.claude/ide), proposes an edit with openDiff, the user accepts it
// in the review, the client writes the file the way Claude Code does, and the Agent layout brings the Code tab forward
// with the changed lines marked. Dismiss clears the marks. Loopback only; no CLI runs.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import WebSocket from 'ws';
import { cleanupTempDirs, makeTempDir } from '../fixtures/temp-dirs';

let app: ElectronApplication;
let page: Page;
let ws = '';
let lockDir = '';
const sockets: WebSocket[] = [];

const ORIGINAL = 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\n';
const PROPOSED = 'export const a = 1;\nexport const b = 2;\nexport const c = 30;\nexport const d = 4;\nexport const e = 5;\n';

test.beforeEach(async () => {
  const base = makeTempDir(join(tmpdir(), 'orbyte-e2e-idefollow-'));
  ws = join(base, 'fixture');
  mkdirSync(join(ws, 'src'), { recursive: true });
  writeFileSync(join(ws, 'src', 'hello.ts'), ORIGINAL);
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=e2e', '-c', 'user.email=e2e@orbyte.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd: ws });
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  const userData = join(base, 'userdata');
  lockDir = join(userData, 'ide-test-locks');
  const env = { ...process.env, ORBYTE_USER_DATA_DIR: userData, ORBYTE_E2E_WORKSPACE: ws, ORBYTE_IDE_LOCK_DIR: lockDir } as Record<string, string>;
  delete env['ELECTRON_RENDERER_URL'];
  delete env['ELECTRON_RUN_AS_NODE'];
  app = await electron.launch({ args: ['.'], env });
  page = await app.firstWindow();
  await page.waitForSelector('.workbench');
  await page.getByRole('button', { name: 'Open folder' }).click();
  await expect(page.locator('.explorer-root')).toContainText('fixture');
});
test.afterEach(async () => {
  for (const s of sockets.splice(0)) s.terminate();
  await app?.close();
});

/** Connects the way claude.exe does: the port from the lock file name, the token from its contents. */
async function connect() {
  let lock = '';
  await expect.poll(() => (existsSync(lockDir) ? (lock = readdirSync(lockDir).find((f) => /^\d+\.lock$/.test(f)) ?? '') : ''), { timeout: 15_000 }).not.toBe('');
  const port = Number(lock.replace('.lock', ''));
  const read = () => JSON.parse(readFileSync(join(lockDir, lock), 'utf8')) as { authToken: string; workspaceFolders: string[] };
  // The folder list is re-written on a timer after a project opens.
  await expect.poll(() => read().workspaceFolders, { timeout: 15_000 }).toContain(ws);
  const { authToken } = read();
  const s = new WebSocket(`ws://127.0.0.1:${port}`, ['mcp'], { headers: { 'x-claude-code-ide-authorization': authToken } });
  sockets.push(s);
  const waiting = new Map<number, (m: Record<string, unknown>) => void>();
  s.on('message', (d) => {
    const m = JSON.parse(String(d)) as Record<string, unknown>;
    if (typeof m['id'] === 'number' && waiting.has(m['id'])) waiting.get(m['id'])!(m);
  });
  await new Promise<void>((res, rej) => (s.once('open', () => res()), s.once('error', rej)));
  let next = 1;
  const request = (method: string, params?: unknown) =>
    new Promise<Record<string, unknown>>((res) => {
      const id = next++;
      waiting.set(id, res);
      s.send(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }));
    });
  const notify = (method: string, params?: unknown) => s.send(JSON.stringify({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) }));
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake-claude', version: '0' } });
  notify('notifications/initialized');
  notify('ide_connected', { pid: 4242 });
  return { request };
}

test('accepting a Claude Code edit over the IDE bridge follows it into the Code tab with the lines marked; Dismiss clears them', async () => {
  const wb = page.locator('.workbench');
  await page.getByRole('button', { name: 'Agent', exact: true }).click();
  await expect(wb).toHaveAttribute('data-layout', 'chat');
  await page.locator('.side-tab', { hasText: 'Notes' }).click();
  await expect(wb).toHaveAttribute('data-side', 'notes');

  const c = await connect();
  const file = join(ws, 'src', 'hello.ts');
  const answer = c.request('tools/call', { name: 'openDiff', arguments: { old_file_path: file, new_file_path: file, new_file_contents: PROPOSED, tab_name: '✻ [Claude Code] hello.ts (e2e) ⧉' } });

  // The review lives in the editor: the Code tab comes forward with it.
  await expect(wb).toHaveAttribute('data-side', 'code');
  const accept = page.getByRole('button', { name: /^Accept/ });
  await expect(accept).toBeVisible({ timeout: 15_000 });
  await accept.click();
  const res = await answer;
  const texts = ((res['result'] as { content: Array<{ text: string }> }).content ?? []).map((x) => x.text);
  expect(texts).toEqual(['FILE_SAVED', PROPOSED]);
  expect(readFileSync(file, 'utf8')).toBe(ORIGINAL); // Orbyte never writes it; Claude Code does

  await page.locator('.side-tab', { hasText: 'Notes' }).click();
  await expect(wb).toHaveAttribute('data-side', 'notes');
  writeFileSync(file, texts[1]!); // what Claude Code does after FILE_SAVED

  await expect(wb).toHaveAttribute('data-side', 'code', { timeout: 15_000 });
  await expect(page.locator('.area-editor')).toBeVisible();
  await expect(page.locator('.editor-host .view-lines')).toContainText('export const e = 5;');
  await expect(page.getByTestId('live-edit-pill')).toBeVisible();
  // Lines 3 (changed) and 5 (added) are marked.
  await expect(page.locator('.editor-host .live-added-line')).toHaveCount(2);

  await page.getByTestId('live-edit-dismiss').click();
  await expect(page.getByTestId('live-edit-pill')).toHaveCount(0);
  await expect(page.locator('.editor-host .live-added-line')).toHaveCount(0);
  await page.getByRole('button', { name: 'IDE', exact: true }).click(); // the layout is shared app-wide; leave it as found
});

test.afterAll(() => cleanupTempDirs());
