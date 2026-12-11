// Manual (the user's real Claude Code config, copied; the real file is never written): the Skills panel's plugin and
// skill switches save into ~/.claude/settings.json. The app is launched with HOME/USERPROFILE pointing at a temp home that
// holds a copy of ~/.claude/settings.json, plugins/ and skills/. One plugin and one skill are switched off and saved (the
// native confirm is answered the way the e2e specs do), then switched back on and saved again. Checks the copy changed
// exactly in enabledPlugins / skillOverrides, the backup was written, every other key is unchanged, the restore, and that
// the real settings.json kept its bytes.
// Run after `npm run build`: npx tsx tests/e2e/real-skills-save.manual.ts [shots dir]
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, type Page } from '@playwright/test';
import { cleanupTempDirs, makeTempDir } from '../fixtures/temp-dirs';

const shots = process.argv[2] ?? tmpdir();
mkdirSync(shots, { recursive: true });
const t0 = Date.now();
const log = (...a: unknown[]) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);
let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  if (!ok) failures++;
  log(ok ? 'PASS' : 'FAIL', name, detail);
};
const sha = (f: string) => createHash('sha256').update(readFileSync(f)).digest('hex').slice(0, 16);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

(async () => {
  const realClaude = join(homedir(), '.claude');
  const realSettings = join(realClaude, 'settings.json');
  if (!existsSync(realSettings)) {
    log('SKIP: no ~/.claude/settings.json');
    return;
  }
  const realBefore = { hash: sha(realSettings), mtime: statSync(realSettings).mtimeMs };
  const base = makeTempDir(join(tmpdir(), 'orbyte-rskills-'));
  const home = join(base, 'home');
  const claude = join(home, '.claude');
  mkdirSync(claude, { recursive: true });
  cpSync(realSettings, join(claude, 'settings.json'));
  for (const d of ['plugins', 'skills']) if (existsSync(join(realClaude, d))) cpSync(join(realClaude, d), join(claude, d), { recursive: true });
  const file = join(claude, 'settings.json');
  const origText = readFileSync(file, 'utf8');
  const orig = JSON.parse(origText) as Record<string, unknown>;
  log('copied settings keys:', Object.keys(orig).join(', '));

  const ws = join(base, 'fixture');
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, 'readme.txt'), 'hello');
  const env = { ...process.env, HOME: home, USERPROFILE: home, ORBYTE_USER_DATA_DIR: join(base, 'userdata'), ORBYTE_E2E_WORKSPACE: ws } as Record<string, string>;
  delete env['ELECTRON_RENDERER_URL'];
  delete env['ELECTRON_RUN_AS_NODE'];
  const app = await electron.launch({ args: ['.'], env });
  try {
    const page: Page = await app.firstWindow();
    // Safety gate: the main process must resolve ~ to the temp home (os.homedir() is what the Skills handlers use), else stop
    // before anything can be saved.
    const seen = await app.evaluate(({ app: a }) => ({ os: (process as any).getBuiltinModule('os').homedir() as string, electron: a.getPath('home') }));
    log('main process home:', JSON.stringify(seen), 'expected', home);
    if (seen.os !== home) throw new Error('The app does not use the temp home; stopping before any save.');
    await app.evaluate(({ dialog }) => {
      (globalThis as any).__asked = [];
      (dialog as { showMessageBox: unknown }).showMessageBox = async (...a: any[]) => {
        (globalThis as any).__asked.push(String((a[1] ?? a[0])?.detail ?? ''));
        return { response: 0, checkboxChecked: false };
      };
    });
    await page.waitForSelector('.workbench');
    await page.getByRole('button', { name: 'Open folder' }).first().click();
    await page.getByRole('button', { name: 'More views' }).click();
    await page.getByRole('menuitem', { name: 'Go to Skills' }).click();
    const panel = page.getByTestId('skills-local');
    await panel.waitFor();
    const tg: any = await page.evaluate(() => (window as any).orbyte.skills.toggles());
    check('app reads the copied settings.json', tg.ok && tg.data.settingsExists, `plugins: ${tg.data?.plugins?.map((p: any) => `${p.id}=${p.enabled}`).join(', ')}`);

    // One plugin that is on.
    const plugSwitch = panel.locator('[role="switch"][aria-label^="Plugin "][aria-checked="true"]').first();
    await plugSwitch.waitFor({ timeout: 15_000 });
    const plugName = ((await plugSwitch.getAttribute('aria-label')) ?? '').replace(/^Plugin /, '');
    const plugId = (tg.data.plugins as Array<{ id: string; name: string; enabled: boolean }>).find((p) => p.name === plugName && p.enabled)!.id;
    // One skill that is on: open groups until a skill switch shows.
    let skillSwitch = panel.locator('[role="switch"][aria-label^="Skill "][aria-checked="true"]').first();
    const heads = panel.locator('.cc-group-head[aria-expanded="false"]');
    for (let i = 0; i < 10 && !(await skillSwitch.count()); i++) {
      if (!(await heads.count())) break;
      await heads.first().click();
      skillSwitch = panel.locator('[role="switch"][aria-label^="Skill "][aria-checked="true"]').first();
    }
    const skillName = ((await skillSwitch.getAttribute('aria-label')) ?? '').replace(/^Skill /, '');
    log('switching off plugin', plugId, 'and skill', skillName);

    const save = async () => {
      await panel.getByTestId('cc-pending').getByRole('button', { name: 'Save…' }).click();
      await page.getByText(/Saved to ~\/\.claude\/settings\.json/).first().waitFor({ timeout: 10_000 });
    };
    await panel.getByRole('switch', { name: `Plugin ${plugName}`, exact: true }).click();
    await panel.getByRole('switch', { name: `Skill ${skillName}`, exact: true }).click();
    await page.screenshot({ path: join(shots, 'skills-staged.png') });
    await save();
    await page.screenshot({ path: join(shots, 'skills-saved.png') });
    const asked = (await app.evaluate(() => (globalThis as any).__asked)) as string[];
    log('confirm dialog detail:', JSON.stringify(asked.at(-1)?.split('\n')[0]), '...');

    const after = JSON.parse(readFileSync(file, 'utf8')) as Record<string, any>;
    const expectedPlugins = { ...(orig['enabledPlugins'] as object), [plugId]: false };
    const expectedOverrides = { ...((orig['skillOverrides'] as object) ?? {}), [skillName]: 'off' };
    check('enabledPlugins changed exactly (one plugin -> false)', same(after['enabledPlugins'], expectedPlugins), JSON.stringify(after['enabledPlugins']));
    check('skillOverrides changed exactly (one skill -> "off")', same(after['skillOverrides'], expectedOverrides), JSON.stringify(after['skillOverrides']));
    const others = Object.keys(orig).filter((k) => k !== 'enabledPlugins' && k !== 'skillOverrides');
    const changed = others.filter((k) => !same(after[k], orig[k]));
    check('every other key unchanged (deep-equal, same key order)', !changed.length && same(Object.keys(after).filter((k) => others.includes(k)), others), changed.join(', '));
    // Byte level: each other key's JSON text as written vs. as it was (2-space JSON on both sides).
    const keyText = (o: Record<string, unknown>, k: string) => JSON.stringify(o[k], null, 2);
    check('every other key byte-identical (serialised)', others.every((k) => keyText(after, k) === keyText(orig, k)));
    const bak = `${file}.orbyte-backup`;
    check('backup written and equal to the original bytes', existsSync(bak) && readFileSync(bak, 'utf8') === origText);

    // Back on.
    await panel.getByRole('switch', { name: `Plugin ${plugName}`, exact: true }).click();
    await panel.getByRole('switch', { name: `Skill ${skillName}`, exact: true }).click();
    await save();
    const restoredText = readFileSync(file, 'utf8');
    const restored = JSON.parse(restoredText);
    check('restore: parsed JSON equals the original', same(restored, orig), same(restored, orig) ? '' : JSON.stringify({ enabledPlugins: restored.enabledPlugins, skillOverrides: restored.skillOverrides }));
    check('restore: file bytes equal the original', restoredText === origText, restoredText === origText ? '' : `original ${origText.length} bytes (CRLF: ${origText.includes('\r\n')}, ends with newline: ${origText.endsWith('\n')}), rewritten ${restoredText.length} bytes`);
    check('backup of the second save holds the first save', readFileSync(bak, 'utf8').includes('"' + plugId + '": false'));
  } finally {
    await app.close();
  }
  const realAfter = { hash: sha(realSettings), mtime: statSync(realSettings).mtimeMs };
  check('the real ~/.claude/settings.json was not touched', same(realBefore, realAfter));
  check('no backup next to the real file from this run', !existsSync(`${realSettings}.orbyte-backup`) || statSync(`${realSettings}.orbyte-backup`).mtimeMs < t0);
  cleanupTempDirs();
  log(failures ? `${failures} check(s) failed` : 'all checks passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error('FAIL', e);
  process.exit(1);
});
