// Live board drawing: when an agent writes a board, the on-screen project opens its Board without taking focus from the
// composer, draws the new elements in one by one, ends with every element, and leaves the file exactly as written.
// The agent is simulated: the board file is written to disk and main sends the same agent:changed event the board tools send.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { drawFlow } from '../../src/main/boards';
import { cleanupTempDirs, makeTempDir } from '../fixtures/temp-dirs';

let app: ElectronApplication;
let page: Page;
let ws = '';

test.beforeEach(async () => {
  const base = makeTempDir(join(tmpdir(), 'orbyte-e2e-boardlive-'));
  ws = join(base, 'fixture');
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, 'readme.txt'), 'hello');
  const env = { ...process.env, ORBYTE_USER_DATA_DIR: join(base, 'userdata'), ORBYTE_E2E_WORKSPACE: ws } as Record<string, string>;
  delete env['ELECTRON_RENDERER_URL'];
  delete env['ELECTRON_RUN_AS_NODE'];
  app = await electron.launch({ args: ['.'], env });
  page = await app.firstWindow();
  await page.waitForSelector('.workbench');
  await page.getByRole('button', { name: 'Open folder' }).click();
});
test.afterEach(async () => {
  await app?.close();
});
test.afterAll(() => cleanupTempDirs());

const FLOW = 'flowchart LR; A[Request] --> B{Valid?}; B -->|yes| C[Save]; B -->|no| D[Reject]; C --> E[Done]';

/** Writes a board like the draw_flow tool does and sends its agent:changed event. Returns the bytes written. */
const agentWritesBoard = async (name: string) => {
  mkdirSync(join(ws, 'drawings'), { recursive: true });
  const text = drawFlow(null, FLOW);
  writeFileSync(join(ws, 'drawings', name), text);
  // Record every data-shown value the board host goes through, from before the event, to see it draw in steps.
  await page.evaluate(() => {
    const w = window as unknown as { __shown: string[] };
    w.__shown = [];
    new MutationObserver(() => {
      const h = document.querySelector<HTMLElement>('[data-testid=excalidraw-host]');
      const v = h?.dataset['shown'];
      if (v !== undefined && w.__shown.at(-1) !== v) w.__shown.push(v);
    }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['data-shown'], childList: true });
  });
  await app.evaluate(({ BrowserWindow }, path) => {
    BrowserWindow.getAllWindows()[0]!.webContents.send('agent:changed', { projectId: 'default', kind: 'board', path, at: Date.now() });
  }, `drawings/${name}`);
  return text;
};

const expectDrawnIn = async (text: string) => {
  const total = (JSON.parse(text) as { elements: unknown[] }).elements.length;
  const host = page.getByTestId('excalidraw-host');
  await expect(host).toHaveAttribute('data-shown', String(total), { timeout: 15_000 });
  await expect(host).not.toHaveAttribute('data-revealing', /.*/);
  const steps = (await page.evaluate(() => (window as unknown as { __shown: string[] }).__shown)).map(Number);
  expect(steps.at(-1)).toBe(total);
  expect(steps.some((n) => n > 0 && n < total)).toBe(true); // it was drawn in, not dropped in at once
  for (let i = 1; i < steps.length; i++) expect(steps[i]!).toBeGreaterThanOrEqual(steps[i - 1]!);
  return total;
};

test('IDE layout: the Board opens beside the Assistant, draws in, focus stays in the composer, file unchanged', async () => {
  const wb = page.locator('.workbench');
  await expect(wb).toHaveAttribute('data-layout', 'ide');
  const prompt = page.locator('#asst-prompt:visible');
  await prompt.click();
  await prompt.fill('draw the request flow');
  const text = await agentWritesBoard('flow.excalidraw');

  await expect(wb).toHaveAttribute('data-view', 'draw');
  await expect(wb).toHaveAttribute('data-boardlive', '');
  await expect(prompt).toBeVisible();
  await expect(page.locator('.draw-select')).toHaveValue('flow.excalidraw');
  await expectDrawnIn(text);
  // The docked Assistant is one readable column (no context column squeezing the chat).
  await expect(page.locator('.area-assistant .asst-side')).toBeHidden();
  expect((await page.locator('.area-assistant .asst-chat').boundingBox())!.width).toBeGreaterThan(300);
  await expect(prompt).toBeFocused();
  await expect(prompt).toHaveValue('draw the request flow');
  await page.waitForTimeout(1500); // longer than the board's save debounce: nothing may be written back
  expect(readFileSync(join(ws, 'drawings', 'flow.excalidraw'), 'utf8')).toBe(text);

  // Leaving the Board ends the live arrangement.
  await page.getByRole('button', { name: 'Go to Code', exact: true }).click();
  await page.getByRole('button', { name: 'Go to Board', exact: true }).click();
  await expect(wb).not.toHaveAttribute('data-boardlive', /.*/);
});

test('Agent layout: the Board side pane opens and draws in; the file is unchanged', async () => {
  const wb = page.locator('.workbench');
  await page.getByRole('button', { name: 'Agent', exact: true }).click();
  await expect(wb).toHaveAttribute('data-layout', 'chat');
  const prompt = page.locator('#asst-prompt:visible');
  await prompt.click();
  const text = await agentWritesBoard('agent-flow.excalidraw');

  await expect(wb).toHaveAttribute('data-side', 'draw');
  await expect(page.locator('.draw-select')).toHaveValue('agent-flow.excalidraw');
  await expectDrawnIn(text);
  await expect(prompt).toBeFocused();
  await page.waitForTimeout(1500);
  expect(readFileSync(join(ws, 'drawings', 'agent-flow.excalidraw'), 'utf8')).toBe(text);
});
