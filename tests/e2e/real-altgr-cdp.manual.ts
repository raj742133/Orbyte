// Manual: how close can automation get to a real AltGr press? Playwright's keyboard has no AltGr; this sends raw key events
// through the Chrome DevTools Protocol (Input.dispatchKeyEvent), which go through Chromium's own input pipeline (not
// synthetic DOM events). Sends (a) an AltGr-style chord: left Ctrl down, then right Alt reported as key "AltGraph"
// (location 2, VK_RMENU), then Space; and (b) a control: real-looking left Ctrl + left Alt + Space. Records what the page
// saw (key, code, ctrl/alt flags, getModifierState('AltGraph')) and whether hold-to-talk started.
// Limit: CDP's `modifiers` bitfield has Alt/Ctrl/Meta/Shift only (no AltGraph bit), and the events skip the OS keyboard
// layout, so Chromium never sets getModifierState('AltGraph'); only the guard's second signal (an Alt that went down as
// key 'AltGraph') can be exercised. A real AltGr on a non-US Windows layout needs a human or OS-level injection.
// Run after `npm run build`: npx tsx tests/e2e/real-altgr-cdp.manual.ts
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron } from '@playwright/test';
import { cleanupTempDirs, makeTempDir } from '../fixtures/temp-dirs';

const t0 = Date.now();
const log = (...a: unknown[]) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);
let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  if (!ok) failures++;
  log(ok ? 'PASS' : 'FAIL', name, detail);
};

(async () => {
  const base = makeTempDir(join(tmpdir(), 'orbyte-raltgr-'));
  const ws = join(base, 'fixture');
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, 'readme.txt'), 'hello');
  const env = { ...process.env, ORBYTE_USER_DATA_DIR: join(base, 'userdata'), ORBYTE_E2E_WORKSPACE: ws } as Record<string, string>;
  delete env['ELECTRON_RENDERER_URL'];
  delete env['ELECTRON_RUN_AS_NODE'];
  delete env['ORBYTE_E2E_FAKE_SPEECH'];
  const app = await electron.launch({ args: ['.'], env });
  try {
    const page = await app.firstWindow();
    await page.waitForSelector('.workbench');
    await page.getByRole('button', { name: 'Open folder' }).first().click();
    await page.waitForSelector('.explorer-root');
    await page.evaluate(() => {
      (window as any).__keys = [];
      for (const t of ['keydown', 'keyup'] as const)
        window.addEventListener(t, (e) => (window as any).__keys.push(`${t} key=${JSON.stringify(e.key)} code=${e.code} loc=${e.location} ctrl=${e.ctrlKey} alt=${e.altKey} AltGraph=${e.getModifierState('AltGraph')}`), true);
    });
    const cdp = await page.context().newCDPSession(page);
    const ALT = 1;
    const CTRL = 2;
    type K = { key: string; code: string; vk: number; loc?: number; text?: string };
    const send = (type: 'rawKeyDown' | 'keyDown' | 'keyUp', k: K, modifiers: number) =>
      cdp.send('Input.dispatchKeyEvent', { type, key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk, location: k.loc ?? 0, modifiers, ...(k.text ? { text: k.text, unmodifiedText: k.text } : {}) });
    const ctrlL: K = { key: 'Control', code: 'ControlLeft', vk: 17, loc: 1 };
    const altGr: K = { key: 'AltGraph', code: 'AltRight', vk: 165, loc: 2 };
    const altL: K = { key: 'Alt', code: 'AltLeft', vk: 18, loc: 1 };
    const space: K = { key: ' ', code: 'Space', vk: 32 };
    const started = async () => {
      await page.waitForTimeout(900);
      const listening = await page.getByTestId('cmdbar-listening').count();
      const notice = await page.getByText(/Voice commands need the on-device speech model/).count();
      return { listening, notice, any: listening + notice > 0 };
    };
    const chord = async (alt: K) => {
      await send('rawKeyDown', ctrlL, CTRL);
      await send('rawKeyDown', alt, CTRL | ALT);
      await send('rawKeyDown', space, CTRL | ALT);
      const s = await started();
      await send('keyUp', space, CTRL | ALT);
      await send('keyUp', alt, CTRL);
      await send('keyUp', ctrlL, 0);
      return s;
    };

    const a = await chord(altGr);
    log('AltGr-style chord, page saw:', JSON.stringify(await page.evaluate(() => (window as any).__keys.splice(0)), null, 1));
    check('AltGr-style chord (Alt reported as key "AltGraph") does not start hold-to-talk', !a.any, JSON.stringify(a));
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);

    const b = await chord(altL);
    log('left Ctrl+Alt+Space, page saw:', JSON.stringify(await page.evaluate(() => (window as any).__keys.splice(0)), null, 1));
    check('control: left Ctrl+Alt+Space via CDP does start hold-to-talk (refuses: no model in this profile)', b.any, JSON.stringify(b));
    log('LIMIT: getModifierState("AltGraph") stays false for CDP events (no AltGraph bit in Input.dispatchKeyEvent modifiers), so signal 1 of the guard is only covered by unit tests.');
  } finally {
    await app.close();
    cleanupTempDirs();
  }
  log(failures ? `${failures} check(s) failed` : 'all checks passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error('FAIL', e);
  process.exit(1);
});
