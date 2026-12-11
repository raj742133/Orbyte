// Manual (real on-device speech model, no human microphone): Chromium's fake microphone plays a WAV file
// (--use-file-for-fake-audio-capture) into the real Parakeet worker, WITHOUT the ORBYTE_E2E_FAKE_SPEECH scripted transcriber.
// Covers hold-to-talk in the command bar (question -> answer + pointer; to-do plan waits for a spoken yes; yes writes TODO.md)
// and click-to-dictate in Notes and the chat composer.
// Needs the speech model already installed in the real profile (%APPDATA%\orbyte-ide\voice-models); it is never downloaded
// here. The four model files are hard-linked (read-only use) into an isolated user-data dir.
// WAV clips: 16 kHz mono, made here with Windows' built-in SAPI voice when missing from <wav dir>. The fake mic file is read
// when a capture stream opens, so the script swaps the file on disk between holds.
// Run after `npm run build`: npx tsx tests/e2e/real-voice.manual.ts [wav dir] [shots dir]
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, type Page } from '@playwright/test';
import { cleanupTempDirs, makeTempDir } from '../fixtures/temp-dirs';

const wavs = process.argv[2] ?? join(tmpdir(), 'orbyte-rvoice-wav');
const shots = process.argv[3] ?? tmpdir();
const CLIPS: Record<string, string> = {
  board: 'Where is the board?',
  // SAPI voices say "buy" so it is heard as "by"/"bi" and "to-dos" as "toduce", so the clips use words a TTS voice says clearly.
  todo: 'Add water the plants to my to-do list.',
  todo2: 'Add to-do pick up milk.',
  yes: 'Yes.',
  notes: 'Remember to call the plumber tomorrow.',
  composer: 'Explain what this project does.',
};
/** Makes any missing clip with Windows' built-in SAPI voice: 16 kHz 16-bit mono, 0.9 s silence before, 0.7 s after. */
function makeClips() {
  mkdirSync(wavs, { recursive: true });
  const missing = Object.keys(CLIPS).filter((k) => !existsSync(join(wavs, `${k}.wav`)));
  if (!missing.length) return;
  const lines = missing.map((k) => `@('${join(wavs, `${k}.wav`).replace(/'/g, "''")}', '${CLIPS[k]!.replace(/'/g, "''")}')`).join(',');
  const ps = `Add-Type -AssemblyName System.Speech
$fmt = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
foreach ($c in @(${lines})) { $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; try { $s.SelectVoice('${process.env['ORBYTE_SAPI_VOICE'] ?? 'Microsoft Zira Desktop'}') } catch {}; $s.Rate = -1
  $pb = New-Object System.Speech.Synthesis.PromptBuilder; $pb.AppendBreak([TimeSpan]::FromMilliseconds(900)); $pb.AppendText($c[1]); $pb.AppendBreak([TimeSpan]::FromMilliseconds(700))
  $s.SetOutputToWaveFile($c[0], $fmt); $s.Speak($pb); $s.Dispose() }`;
  execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'inherit' });
}
mkdirSync(shots, { recursive: true });
const realModels = join(process.env['APPDATA'] ?? '', 'orbyte-ide', 'voice-models');
const FILES = ['parakeet-encoder.int8.onnx', 'parakeet-decoder.int8.onnx', 'parakeet-joiner.int8.onnx', 'parakeet-tokens.txt'];
const t0 = Date.now();
const log = (...a: unknown[]) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);
let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  if (!ok) failures++;
  log(ok ? 'PASS' : 'FAIL', name, detail);
};
const wavSeconds = (f: string) => (statSync(f).size - 44) / 32000;

(async () => {
  if (!FILES.every((f) => existsSync(join(realModels, f)))) {
    log('SKIP: the speech model is not installed in', realModels, '- not downloading it here (needs the user’s consent).');
    return;
  }
  makeClips();
  const base = makeTempDir(join(tmpdir(), 'orbyte-rvoice-'));
  const ws = join(base, 'fixture');
  const ud = join(base, 'userdata');
  mkdirSync(join(ud, 'voice-models'), { recursive: true });
  for (const f of FILES) {
    try {
      linkSync(join(realModels, f), join(ud, 'voice-models', f));
    } catch {
      copyFileSync(join(realModels, f), join(ud, 'voice-models', f));
    }
  }
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, 'README.md'), '# Fixture\n');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: ws });
  const mic = join(base, 'mic.wav');
  const say = (clip: string) => {
    copyFileSync(join(wavs, `${clip}.wav`), mic);
    return wavSeconds(mic);
  };
  say('board');
  const env = { ...process.env, ORBYTE_USER_DATA_DIR: ud, ORBYTE_E2E_WORKSPACE: ws } as Record<string, string>;
  delete env['ELECTRON_RENDERER_URL'];
  delete env['ELECTRON_RUN_AS_NODE'];
  delete env['ORBYTE_E2E_FAKE_SPEECH'];
  const app = await electron.launch({
    args: ['.', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${mic}%noloop`],
    env,
  });
  const page: Page = await app.firstWindow();
  page.on('pageerror', (e) => log('PAGE ERROR:', String(e).slice(0, 400)));
  log('chromium switch seen by main:', await app.evaluate(({ app: a }) => a.commandLine.getSwitchValue('use-file-for-fake-audio-capture')));
  await page.waitForSelector('.workbench');
  await page.getByRole('button', { name: 'Open folder' }).first().click();
  await page.waitForSelector('.explorer-root');
  // The composer's Dictate button needs a provider configured (it is never run here).
  const added: any = await page.evaluate((t) => (window as any).orbyte.providers.add(t), { label: 'Claude Code', kind: 'claude-code', target: JSON.stringify({ command: 'claude', loginTermsAcknowledged: true, model: 'haiku' }) });
  log('provider added (not run):', added.ok);
  await page.reload();
  await page.waitForSelector('.workbench');
  await page.waitForTimeout(1500);
  if (!(await page.locator('.explorer-root').count())) await page.getByRole('button', { name: 'Open folder' }).first().click();
  await page.waitForSelector('.explorer-root');
  const st: any = await page.evaluate(() => (window as any).orbyte.voice.status({}));
  check('speech model ready (real files, no fake transcriber)', st.ok && st.data.state === 'ready', JSON.stringify(st.data));
  await page.evaluate(() => {
    (window as any).__vt = [];
    (window as any).orbyte.events.on('voice:text', (e: unknown) => (window as any).__vt.push(e));
  });
  const voiceText = async () => {
    const v = (await page.evaluate(() => (window as any).__vt.splice(0))) as Array<{ kind: string; text: string }>;
    return v;
  };

  const hold = async (seconds: number) => {
    await page.keyboard.down('Control');
    await page.keyboard.down('Alt');
    await page.keyboard.down('Space');
    await page.getByTestId('cmdbar-listening').waitFor({ timeout: 10_000 });
    await page.waitForTimeout(seconds * 1000 + 500);
    await page.keyboard.up('Space');
    await page.keyboard.up('Alt');
    await page.keyboard.up('Control');
  };

  // 1. A spoken question.
  await hold(say('board'));
  const answer = page.getByTestId('cmdbar-answer');
  await answer.waitFor({ timeout: 30_000 }).catch(() => undefined);
  const answerText = (await answer.count()) ? await answer.innerText() : '(no answer shown)';
  const ev1 = await voiceText();
  log('voice:text events (board):', JSON.stringify(ev1));
  check('real transcript of "Where is the board?"', /where is the board/i.test(answerText), answerText.replace(/\s+/g, ' '));
  const pointer = page.getByTestId('pointer');
  const target = (await pointer.count()) ? await pointer.getAttribute('data-target') : null;
  check('pointer on the Board button', target === 'board-tab', `data-target=${target}`);
  await page.screenshot({ path: join(shots, 'voice-1-answer-pointer.png') });

  // 2. A spoken to-do in natural phrasing, then the documented phrasing; the plan must wait for the spoken yes.
  const plan = page.getByRole('alertdialog', { name: 'Confirm this plan' });
  // "todo2" (documented phrasing) is cancelled with Esc; "todo" (natural phrasing) is then answered with a spoken yes.
  for (const clip of ['todo2', 'todo']) {
    await page.waitForTimeout(3500); // let the pointer fade
    await hold(say(clip));
    await plan.waitFor({ timeout: 30_000 }).catch(() => undefined);
    const ev = await voiceText();
    log(`voice:text events (${clip}):`, JSON.stringify(ev));
    const shown = (await plan.count()) ? (await plan.innerText()).replace(/\s+/g, ' ') : (await page.locator('.cmdbar').first().innerText().catch(() => '')).replace(/\s+/g, ' ');
    const want = clip === 'todo' ? /Add “water the plants” to the to-dos/i : /Add “pick ?up milk” to the to-dos/i; // Parakeet writes "pickup"
    check(`"${CLIPS[clip]}" produced the exact to-do plan`, (await plan.count()) > 0 && want.test(shown), shown.slice(0, 240));
    await page.screenshot({ path: join(shots, `voice-2-plan-${clip}.png`) });
    if (clip === 'todo2') {
      await page.keyboard.press('Escape');
      await page.waitForTimeout(800);
      await page.keyboard.press('Escape');
    }
  }
  await page.waitForTimeout(1000);
  check('nothing written before the yes', !existsSync(join(ws, 'TODO.md')));
  if (await plan.count()) {
    await hold(say('yes'));
    let todo = '';
    for (let i = 0; i < 30 && !/water the plants/i.test(todo); i++) {
      await page.waitForTimeout(1000);
      todo = existsSync(join(ws, 'TODO.md')) ? readFileSync(join(ws, 'TODO.md'), 'utf8') : '';
    }
    log('voice:text events (yes):', JSON.stringify(await voiceText()));
    check('spoken "yes" wrote TODO.md (only the confirmed item)', /- \[ \] water the plants/i.test(todo) && !/milk/i.test(todo), JSON.stringify(todo));
    await page.screenshot({ path: join(shots, 'voice-3-after-yes.png') });
  }
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');

  // 3. Notes dictation (click to start, click to stop; the refined transcript replaces the live one).
  await page.getByRole('button', { name: 'Go to Notes' }).click();
  const box = page.getByLabel('Project notes');
  await box.waitFor();
  const secs = say('notes');
  await page.getByRole('button', { name: 'Dictate into notes' }).click();
  await page.getByRole('button', { name: 'Stop dictation' }).waitFor({ timeout: 10_000 });
  await page.waitForTimeout(secs * 1000 + 500);
  await page.getByRole('button', { name: 'Stop dictation' }).click();
  let notes = '';
  for (let i = 0; i < 30 && !/plumber/i.test(notes); i++) {
    await page.waitForTimeout(1000);
    notes = await box.inputValue();
  }
  await page.waitForTimeout(2000);
  notes = await box.inputValue();
  log('voice:text events (notes):', JSON.stringify(await voiceText()));
  check('Notes dictation got the real words', /call the plumber tomorrow/i.test(notes), JSON.stringify(notes));
  await page.screenshot({ path: join(shots, 'voice-4-notes.png') });

  // 4. Chat composer dictation.
  await page.getByRole('button', { name: 'Go to Assistant' }).click();
  const prompt = page.locator('#asst-prompt:visible').first();
  await prompt.waitFor({ timeout: 10_000 }).catch(() => undefined);
  const dictate = page.getByRole('button', { name: 'Dictate', exact: true }).first();
  if (await dictate.count()) {
    const s2 = say('composer');
    await dictate.click();
    await page.getByRole('button', { name: 'Stop dictation' }).first().waitFor({ timeout: 10_000 });
    await page.waitForTimeout(s2 * 1000 + 500);
    await page.getByRole('button', { name: 'Stop dictation' }).first().click();
    let text = '';
    for (let i = 0; i < 30 && !/project/i.test(text); i++) {
      await page.waitForTimeout(1000);
      text = await prompt.inputValue().catch(() => '');
    }
    await page.waitForTimeout(2000);
    text = await prompt.inputValue().catch(() => '');
    log('voice:text events (composer):', JSON.stringify(await voiceText()));
    check('composer dictation got the real words', /explain what this project does/i.test(text), JSON.stringify(text));
    await page.screenshot({ path: join(shots, 'voice-5-composer.png') });
  } else check('composer has a Dictate button', false, 'not found');

  await app.close();
  cleanupTempDirs();
  log(failures ? `${failures} check(s) failed` : 'all checks passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error('FAIL', e);
  process.exit(1);
});
