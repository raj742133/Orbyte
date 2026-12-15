// Voice Drifty features in the built app: typed app questions answered with the on-screen pointer, Yes/No before side
// effects, the View > Voice commands switch, hold-to-talk with a scripted transcriber (ORBYTE_E2E_FAKE_SPEECH) and
// Chromium's fake microphone (no real audio), and sign-in popups in the built-in browser (local 127.0.0.1 pages only).
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { cleanupTempDirs, makeTempDir } from '../fixtures/temp-dirs';

let app: ElectronApplication;
let page: Page;
let ws = '';

async function launch(extraEnv: Record<string, string> = {}, args: string[] = []) {
  const base = makeTempDir(join(tmpdir(), 'orbyte-e2e-voice-'));
  ws = join(base, 'fixture');
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, 'readme.txt'), 'hello');
  const env = { ...process.env, ORBYTE_USER_DATA_DIR: join(base, 'userdata'), ORBYTE_E2E_WORKSPACE: ws, ...extraEnv } as Record<string, string>;
  delete env['ELECTRON_RENDERER_URL'];
  delete env['ELECTRON_RUN_AS_NODE'];
  app = await electron.launch({ args: ['.', ...args], env });
  page = await app.firstWindow();
  await page.waitForSelector('.workbench');
  await page.getByRole('button', { name: 'Open folder' }).first().click();
}
test.afterEach(async () => {
  await app?.close();
});
test.afterAll(() => cleanupTempDirs());

const box = (sel: string) => page.locator(sel).evaluate((el) => { const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; });

test('typed app question: answer in the bar and a ring on the right element', async () => {
  await launch();
  await page.keyboard.press('Alt+Space');
  await page.getByLabel('What do you want to do?').fill('where is the board?');
  await expect(page.locator('.cmdbar-plan')).toContainText('Answer this question');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('cmdbar-answer')).toContainText('The Board is the Board button in the dock');
  const pointer = page.getByTestId('pointer');
  await expect(pointer).toHaveAttribute('data-target', 'board-tab');
  // The ring surrounds the visible Board button in the dock (4 px padding).
  const target = await page.locator('.workbench:visible [data-point="board-tab"]').evaluate((el) => { const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; });
  const ring = await box('.pointer-ring');
  expect(Math.abs(ring.x - (target.x - 4))).toBeLessThan(2);
  expect(Math.abs(ring.y - (target.y - 4))).toBeLessThan(2);
  expect(Math.abs(ring.w - (target.w + 8))).toBeLessThan(2);
  await expect(page.locator('.pointer-arrow')).toBeVisible();
  // Gone after about three seconds.
  await expect(pointer).toHaveCount(0, { timeout: 6000 });
  // "Show me again" repeats it.
  await page.getByRole('button', { name: 'Show me again' }).click();
  await expect(page.getByTestId('pointer')).toHaveAttribute('data-target', 'board-tab');

  // Other questions answer from live state.
  await page.getByLabel('What do you want to do?').fill('which session needs me');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('cmdbar-answer')).toContainText('Nothing needs you right now');
  await expect(page.getByTestId('pointer')).toHaveAttribute('data-target', 'status-line');
});

test('a side-effect plan waits for Yes: Esc writes nothing, Enter writes TODO.md', async () => {
  await launch();
  const todo = join(ws, 'TODO.md');
  await page.keyboard.press('Alt+Space');
  await page.getByLabel('What do you want to do?').fill('add to-do write the release notes');
  await expect(page.locator('.cmdbar-plan')).toContainText('asks first');
  await page.keyboard.press('Enter');
  const plan = page.getByRole('alertdialog', { name: 'Confirm this plan' });
  await expect(plan).toContainText('Add “write the release notes” to the to-dos');
  await page.keyboard.press('Escape');
  await expect(page.getByText('Cancelled. Nothing was done.')).toBeVisible();
  await page.waitForTimeout(500);
  expect(existsSync(todo)).toBe(false);

  await page.getByLabel('What do you want to do?').fill('add to-do write the release notes');
  await page.keyboard.press('Enter');
  await expect(plan).toBeVisible();
  await page.keyboard.press('Enter'); // yes
  await expect(page.getByRole('dialog', { name: 'Command bar' })).toHaveCount(0);
  await expect.poll(() => (existsSync(todo) ? readFileSync(todo, 'utf8') : ''), { timeout: 10_000 }).toContain('- [ ] write the release notes');
});

test('View > Voice commands off: the hold shortcut does nothing; the choice is kept', async () => {
  await launch();
  const view = () => page.getByRole('menuitem', { name: 'View' }).first();
  await view().click();
  const sw = page.getByRole('menuitemcheckbox', { name: /Voice commands/ });
  await expect(sw).toHaveAttribute('aria-checked', 'true');
  await sw.click();
  await page.keyboard.down('Control');
  await page.keyboard.down('Alt');
  await page.keyboard.down('Space');
  await page.waitForTimeout(400);
  await page.keyboard.up('Space');
  await page.keyboard.up('Alt');
  await page.keyboard.up('Control');
  await expect(page.getByRole('dialog', { name: 'Command bar' })).toHaveCount(0);
  await page.reload();
  await page.waitForSelector('.workbench');
  await view().click();
  await expect(page.getByRole('menuitemcheckbox', { name: /Voice commands/ })).toHaveAttribute('aria-checked', 'false');
});

test('hold to talk without the speech model: refuses and offers the download, nothing downloaded', async () => {
  await launch();
  await page.keyboard.down('Control');
  await page.keyboard.down('Alt');
  await page.keyboard.down('Space');
  await expect(page.getByText(/Voice commands need the on-device speech model/)).toBeVisible();
  await page.keyboard.up('Space');
  await page.keyboard.up('Alt');
  await page.keyboard.up('Control');
  await expect(page.getByRole('button', { name: 'Get the speech model…' })).toBeVisible();
  await expect(page.getByLabel('What do you want to do?')).toBeVisible(); // typing still works
  const st = await page.evaluate(() => (window as unknown as { orbyte: { voice: { status(a: object): Promise<{ ok: boolean; data?: { state: string } }> } } }).orbyte.voice.status({}));
  expect(st.ok && st.data?.state).toBe('missing');
});

test('hold to talk (scripted transcriber, fake microphone): live words, answer, then a spoken plan and a spoken yes', async () => {
  await launch({ ORBYTE_E2E_FAKE_SPEECH: 'where is the board|add to-do buy milk|yes' }, ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream']);
  const hold = async (ms: number, during?: () => Promise<void>) => {
    await page.keyboard.down('Control');
    await page.keyboard.down('Alt');
    await page.keyboard.down('Space');
    await expect(page.getByTestId('cmdbar-listening')).toBeVisible();
    if (during) await during();
    await page.waitForTimeout(ms);
    await page.keyboard.up('Space');
    await page.keyboard.up('Alt');
    await page.keyboard.up('Control');
  };
  await hold(1500, async () => {
    await expect(page.getByTestId('cmdbar-listening')).toContainText('where', { timeout: 10_000 });
  });
  await expect(page.getByTestId('cmdbar-answer')).toContainText('Heard “where is the board”', { timeout: 15_000 });
  await expect(page.getByTestId('pointer')).toHaveAttribute('data-target', 'board-tab');

  await hold(1500);
  const plan = page.getByRole('alertdialog', { name: 'Confirm this plan' });
  await expect(plan).toContainText('Add “buy milk” to the to-dos', { timeout: 15_000 });
  await page.waitForTimeout(400);
  expect(existsSync(join(ws, 'TODO.md'))).toBe(false); // nothing before the yes
  await hold(1200, async () => {
    await expect(page.getByTestId('cmdbar-listening')).toContainText(/yes or no|yes/);
  });
  await expect.poll(() => (existsSync(join(ws, 'TODO.md')) ? readFileSync(join(ws, 'TODO.md'), 'utf8') : ''), { timeout: 15_000 }).toContain('- [ ] buy milk');
});

test('browser: a sign-in popup is a linked child window that closes itself; target=_blank stays a tab', async () => {
  const server: Server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    if (req.url === '/popup') {
      res.end('<title>Sign in</title><p>signing in</p><script>window.opener.postMessage("token-ok", "*"); setTimeout(() => window.close(), 400);</script>');
    } else if (req.url === '/second') {
      res.end('<title>Second page</title><p>two</p>');
    } else {
      res.end(
        '<title>Opener</title><a id="blank" href="/second" target="_blank">new tab</a><button id="go">Sign in with Test</button>' +
          '<script>window.addEventListener("message", (e) => { document.title = "Signed in: " + e.data; });' +
          'document.getElementById("go").onclick = () => window.open("/popup", "signin", "popup,width=480,height=600");</script>',
      );
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await launch();
    await page.getByRole('button', { name: 'Go to Browser' }).click();
    const address = page.getByLabel('Browser address or search');
    await address.fill(origin.replace('http://', ''));
    await address.press('Enter');
    await expect(page.getByRole('tab', { name: 'Opener' })).toBeVisible({ timeout: 15_000 });
    const tabJs = (js: string) =>
      app.evaluate(async ({ BrowserWindow }, code) => {
        const kids = BrowserWindow.getAllWindows().find((w) => !w.getParentWindow())!.contentView.children as unknown as Array<{ webContents: { getURL(): string; executeJavaScript(s: string, g: boolean): Promise<unknown> } }>;
        return kids.find((k) => k.webContents.getURL().endsWith('/'))!.webContents.executeJavaScript(code, true);
      }, js);
    const windows = () =>
      app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().map((w) => ({ url: w.webContents.getURL(), child: !!w.getParentWindow(), w: w.getBounds().width, h: w.getBounds().height, opener: '' })),
      );
    await tabJs('document.getElementById("go").click()');
    // The popup opens as its own small window, a child of the app window...
    await expect.poll(async () => (await windows()).find((w) => w.child)?.url ?? '', { timeout: 10_000 }).toContain('/popup');
    const pop = (await windows()).find((w) => w.child)!;
    expect(pop.w).toBeLessThanOrEqual(520);
    // ...linked to its opener (postMessage reached it) and closed by itself.
    await expect.poll(() => tabJs('document.title'), { timeout: 10_000 }).toBe('Signed in: token-ok');
    await expect.poll(async () => (await windows()).length, { timeout: 10_000 }).toBe(1);
    // A popup has no Node or app bridge, same as a tab: checked on a second one before it closes.
    await tabJs('document.getElementById("go").click()');
    await expect.poll(async () => (await windows()).length, { timeout: 10_000 }).toBe(2);
    const iso = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.getParentWindow())?.webContents.executeJavaScript('typeof require + "," + typeof process + "," + typeof window.orbyte'));
    expect(iso).toBe('undefined,undefined,undefined');
    await expect.poll(async () => (await windows()).length, { timeout: 10_000 }).toBe(1);
    // A normal target=_blank link opens a tab, not a window. Clicked with the mouse (WebView2 ignores a script click on it).
    const [x, y] = (await tabJs('(() => { const b = document.getElementById("blank").getBoundingClientRect(); return [Math.round(b.x + b.width / 2), Math.round(b.y + b.height / 2)]; })()')) as number[];
    await app.evaluate(async ({ BrowserWindow }, p) => {
      const kids = BrowserWindow.getAllWindows().find((w) => !w.getParentWindow())!.contentView.children as unknown as Array<{ webContents: { getURL(): string; sendInputEvent(e: object): void } }>;
      const wc = kids.find((k) => k.webContents.getURL().endsWith('/'))!.webContents;
      wc.sendInputEvent({ type: 'mouseDown', x: p.x, y: p.y, button: 'left', clickCount: 1 });
      wc.sendInputEvent({ type: 'mouseUp', x: p.x, y: p.y, button: 'left', clickCount: 1 });
    }, { x, y });
    await expect(page.getByRole('tab', { name: 'Second page' })).toBeVisible({ timeout: 15_000 });
    expect((await windows()).length).toBe(1);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('Notion from the command bar (fake Notion on 127.0.0.1): not connected offers settings; typed and spoken plans write only on yes', async () => {
  const DB_ID = '01234567-89ab-cdef-0123-456789abcdef';
  const posts: Array<{ properties: Record<string, any>; parent: unknown }> = [];
  const server: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const json = (status: number, body: unknown) => (res.writeHead(status, { 'content-type': 'application/json' }), res.end(JSON.stringify(body)));
      if (req.headers.authorization !== `Bearer secret_${'E2e'.repeat(10)}`) return json(401, { message: 'bad token' });
      if (req.method === 'GET' && req.url === '/v1/users/me') return json(200, { object: 'user', id: 'u', bot: { workspace_name: 'Test space' } });
      if (req.method === 'GET' && req.url === `/v1/databases/${DB_ID}`) {
        return json(200, { object: 'database', id: DB_ID, title: [{ plain_text: 'Planner' }], properties: { Name: { type: 'title' }, Done: { type: 'checkbox' }, Date: { type: 'date' } } });
      }
      if (req.method === 'POST' && req.url === '/v1/pages') {
        posts.push(JSON.parse(raw));
        return json(200, { object: 'page', id: 'a'.repeat(32) });
      }
      return json(404, { message: 'unexpected' });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const notionUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await launch({ ORBYTE_E2E_NOTION_URL: notionUrl, ORBYTE_E2E_FAKE_SPEECH: 'add call the bank to my Notion planner for today|yes' }, ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream']);
    const bar = () => page.getByLabel('What do you want to do?');
    const plan = page.getByRole('alertdialog', { name: 'Confirm this plan' });

    // Not connected: no plan, a way to the settings, no secret field in the bar.
    await page.keyboard.press('Alt+Space');
    await bar().fill('add buy milk to Notion');
    await expect(page.locator('.cmdbar-plan')).toContainText('asks first');
    await page.keyboard.press('Enter');
    await expect(page.getByText(/Notion is not connected, so nothing was done/)).toBeVisible();
    await expect(plan).toHaveCount(0);
    await expect(page.locator('.cmdbar input[type="password"]')).toHaveCount(0);
    await page.getByRole('button', { name: 'Open Notion settings' }).click();
    await expect(page.locator('#notes-tab-notion:visible')).toHaveAttribute('aria-selected', 'true');

    // Connect and link the way the Notion tab does (fake secret, fake database), straight through the bridge. Storing a
    // secret asks in a main-process dialog; the test answers it the way shell.spec #9 does.
    const enc = await page.evaluate(() => (window as unknown as { orbyte: { secrets: { status(): Promise<{ ok: boolean; data?: { available: boolean } }> } } }).orbyte.secrets.status());
    test.skip(!(enc.ok && enc.data?.available), 'OS encryption unavailable on this machine');
    await app.evaluate(({ dialog }) => {
      (dialog as { showMessageBox: unknown }).showMessageBox = async () => ({ response: 0, checkboxChecked: false });
    });
    const linked = await page.evaluate(async ([token, db]) => {
      const n = (window as unknown as { orbyte: { notion: { connect(a: object): Promise<{ ok: boolean }>; link(a: object): Promise<{ ok: boolean; data?: unknown }> } } }).orbyte.notion;
      await n.connect({ token });
      return n.link({ database: db });
    }, [`secret_${'E2e'.repeat(10)}`, DB_ID.replace(/-/g, '')]);
    expect(linked.ok).toBe(true);

    // Typed: the plan names the database and the text; Esc writes nothing, Enter writes once.
    await page.keyboard.press('Alt+Space');
    await bar().fill('add buy milk to Notion');
    await page.keyboard.press('Enter');
    await expect(plan).toContainText('Add “buy milk” as a new item in the Notion database “Planner”');
    await page.keyboard.press('Escape');
    await expect(page.getByText('Cancelled. Nothing was done.')).toBeVisible();
    await page.waitForTimeout(500);
    expect(posts).toHaveLength(0);
    await bar().fill('add buy milk to Notion');
    await page.keyboard.press('Enter');
    await expect(plan).toBeVisible();
    await page.keyboard.press('Enter'); // yes
    await expect.poll(() => posts.length, { timeout: 10_000 }).toBe(1);
    expect(posts[0]!.properties['Name']).toEqual({ title: [{ text: { content: 'buy milk' } }] });
    expect(posts[0]!.properties['Date']).toBeUndefined();
    await expect(page.getByText(/Added “buy milk” to Notion \(Planner\)/)).toBeVisible();

    // Spoken: planner item for today, nothing before the spoken yes.
    const hold = async (ms: number) => {
      await page.keyboard.down('Control');
      await page.keyboard.down('Alt');
      await page.keyboard.down('Space');
      await expect(page.getByTestId('cmdbar-listening')).toBeVisible();
      await page.waitForTimeout(ms);
      await page.keyboard.up('Space');
      await page.keyboard.up('Alt');
      await page.keyboard.up('Control');
    };
    await hold(1500);
    await expect(plan).toContainText(/Add “call the bank” as a new item in the Notion database “Planner”, dated today \(\d{4}-\d{2}-\d{2}\)/, { timeout: 15_000 });
    await page.waitForTimeout(400);
    expect(posts).toHaveLength(1);
    await hold(1200);
    await expect.poll(() => posts.length, { timeout: 15_000 }).toBe(2);
    expect(posts[1]!.properties['Name']).toEqual({ title: [{ text: { content: 'call the bank' } }] });
    expect(posts[1]!.properties['Date']).toEqual({ date: { start: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) } });
  } finally {
    await new Promise((r) => server.close(r));
  }
});
