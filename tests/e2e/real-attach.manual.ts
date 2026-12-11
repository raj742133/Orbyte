// Manual: real claude CLI. (1) attach an image and a video through the real composer, (2) ask for a whole-project architecture diagram.
// Throwaway fixture project only. PROVIDER=agy runs it on Antigravity; ONLY=diagram skips the attachment steps; CLIP=mp4 uses a real MP4 clip (needs ffmpeg). Run: npm run build && npx tsx tests/e2e/real-attach.manual.ts
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, type Page } from '@playwright/test';
import { makeTempDir } from '../fixtures/temp-dirs';

const base = makeTempDir(join(tmpdir(), 'orbyte-real-att-'));
const ws = join(base, 'fixture');
const files: Record<string, string> = {
  'src/api/server.ts': "import { login } from '../auth/login';\nimport { getOrders } from '../orders/repo';\nexport function start() { login('a'); getOrders(); }\n",
  'src/auth/login.ts': "import { query } from '../db/client';\nexport function login(u: string) { return query('select * from users where name=' + u); }\n",
  'src/orders/repo.ts': "import { query } from '../db/client';\nimport { sendReceipt } from '../mail/sender';\nexport function getOrders() { sendReceipt(); return query('select * from orders'); }\n",
  'src/mail/sender.ts': "export function sendReceipt() { /* smtp */ }\n",
  'src/db/client.ts': "export function query(sql: string) { return sql; }\n",
  'README.md': '# Shop backend\nAPI -> auth, orders -> db; orders also mail receipts.\n',
};
for (const [p, c] of Object.entries(files)) {
  mkdirSync(join(ws, p, '..'), { recursive: true });
  writeFileSync(join(ws, p), c);
}
execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: ws });

const done = (page: Page, n: number, t = 120000) =>
  page.waitForFunction((k) => document.querySelectorAll('.task-status[data-status="completed"], .task-status[data-status="failed"]').length >= 0 && !!document.querySelector('.task-status[data-status="completed"], .task-status[data-status="failed"]') && document.querySelectorAll('.msg-text').length >= k, n, { timeout: t }).catch(async (e) => { console.log('TIMEOUT prompt=', JSON.stringify(await page.locator('#asst-prompt').inputValue()), 'runDisabled=', await page.getByRole('button', { name: 'Run' }).isDisabled().catch(() => 'n/a'), 'errors=', await page.locator('.error, [role=alert]').allInnerTexts()); throw e; });

(async () => {
  const env = { ...process.env, ORBYTE_USER_DATA_DIR: join(base, 'userdata'), ORBYTE_E2E_WORKSPACE: ws } as Record<string, string>;
  delete env['ELECTRON_RENDERER_URL'];
  delete env['ELECTRON_RUN_AS_NODE'];
  const app = await electron.launch({ args: ['.'], env });
  const page = await app.firstWindow();
  await page.waitForSelector('.workbench');
  await page.getByRole('button', { name: 'Open folder' }).click();
  await page.waitForSelector('.explorer-root');
  await page.evaluate((agy) => (window as any).orbyte.providers.add(agy ? { label: 'Antigravity CLI', kind: 'agent-cli', target: JSON.stringify({ command: 'agy', mode: 'login', loginTermsAcknowledged: true }) } : { label: 'Claude Code', kind: 'claude-code', target: JSON.stringify({ command: 'claude', loginTermsAcknowledged: true }) }), process.env['PROVIDER'] === 'agy');
  await page.reload();
  await page.waitForSelector('.workbench');
  await page.getByRole('button', { name: 'Open folder' }).click();
  await page.waitForSelector('.explorer-root');
  await page.getByRole('button', { name: 'Go to Assistant' }).click();

  await page.evaluate('window.__name = (f) => f');
  // Make a PNG and a WebM in the page itself (no extra tools): the PNG shows a word, the video shows two words over time.
  const media = await page.evaluate(async (wantMp4) => {
    const c = document.createElement('canvas');
    c.width = 900; c.height = 300;
    const g = c.getContext('2d')!;
    const draw = (t: string, bg: string) => { g.fillStyle = bg; g.fillRect(0, 0, 900, 300); g.fillStyle = '#000'; g.font = 'bold 90px sans-serif'; g.fillText(t, 40, 180); };
    draw('TANGERINE-4821', '#fff');
    const png = c.toDataURL('image/png').split(',')[1]!;
    draw('FIRST-LLAMA', '#ff0');
    const stream = c.captureStream(15);
    const mime = (wantMp4 ? ['video/mp4;codecs=avc1', 'video/mp4'] : []).find((m) => MediaRecorder.isTypeSupported(m)) ?? 'video/webm';
    const rec = new MediaRecorder(stream, { mimeType: mime });
    const chunks: Blob[] = [];
    rec.ondataavailable = (e) => chunks.push(e.data);
    const stopped = new Promise((r) => (rec.onstop = r));
    let cur = ['FIRST-LLAMA', '#ff0'];
    const tick = setInterval(() => draw(cur[0]!, cur[1]!), 66); // a real recording keeps producing frames
    rec.start();
    await new Promise((r) => setTimeout(r, 1500));
    cur = ['SECOND-OTTER', '#0ff'];
    await new Promise((r) => setTimeout(r, 1500));
    clearInterval(tick);
    rec.stop();
    await stopped;
    const buf = new Uint8Array(await new Blob(chunks).arrayBuffer());
    let s = ''; for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    return { png, webm: btoa(s), mime };
  }, process.env['CLIP'] === 'mp4');
  const ext = media.mime.startsWith('video/mp4') ? 'mp4' : 'webm';
  console.log('clip container:', media.mime);
  writeFileSync(join(base, 'word.png'), Buffer.from(media.png, 'base64'));
  writeFileSync(join(base, `clip.${ext}`), Buffer.from(media.webm, 'base64'));
  console.log('made media', Buffer.from(media.png, 'base64').length, 'png bytes,', Buffer.from(media.webm, 'base64').length, 'webm bytes');

  const send = async (t: string) => {
    await page.locator('#asst-prompt').fill(t);
    await page.locator('#asst-prompt').press('Enter');
  };
  const newChat = async () => {
    await page.locator('.asst-new').first().dispatchEvent('click');
    await page.waitForFunction(() => document.querySelectorAll('.asst-chat .msg-text').length === 0 && !document.querySelector('.task-status[data-status="running"], .task-status[data-status="queued"], .task-status[data-status="awaiting-approval"]'), null, { timeout: 120000 });
  };
  const attach = async (f: string) => {
    await page.locator('input[type=file]').setInputFiles(join(base, f));
    await page.waitForSelector('.attach-chips li', { timeout: 30000 });
    await page.waitForFunction(() => !/Preparing/i.test(document.querySelector('.attach-chips')?.textContent ?? ''), null, { timeout: 60000 }).catch(() => console.log('chip still says Preparing after 60s'));
  };

  if (process.env['ONLY'] !== 'diagram') {
  // 1) image
  await attach('word.png');
  await send('What word is written in the attached image? Answer with just the word.');
  await done(page, 1);
  const t1 = await page.locator('.asst-chat').innerText();
  console.log('IMAGE ->', /TANGERINE/i.test(t1) ? 'PASS (agent read the word)' : 'FAIL', '\n', t1.slice(-400));

  // 2) video
  await newChat();
  await attach(`clip.${ext}`);
  const chip = await page.locator('.attach-chips').innerText();
  console.log('video chip:', chip.replace(/\s+/g, ' '));
  await send('This is a short video. List the words shown, in the order they appear.');
  await done(page, 1);
  const t2 = await page.locator('.asst-chat').innerText();
  console.log('VIDEO ->', /FIRST/i.test(t2) && /SECOND/i.test(t2) ? 'PASS (both words, in order?)' : 'PARTIAL/FAIL', '\n', t2.slice(-500));

  }

  // 3) whole-project diagram
  if (process.env['ONLY'] !== 'diagram') await newChat();
  await send('Make an architecture diagram of my entire project.');
  await page.getByRole('button', { name: /approve and write/i }).first().waitFor({ timeout: 420000 }); // the run waits for approval, so it never reaches 'completed' first
  const t3 = await page.locator('.asst-chat').innerText();
  console.log('approve buttons:', await page.getByRole('button', { name: /approve/i }).evaluateAll((els) => els.map((e) => (e.textContent ?? '') + (e.hasAttribute('disabled') ? ' [disabled]' : ''))));
  await page.getByRole('button', { name: /approve and write/i }).last().click({ timeout: 30000 }).catch((e) => console.log('click failed', String(e).slice(0, 200)));
  await page.waitForFunction(() => !document.querySelector('.task-status[data-status="running"], .task-status[data-status="queued"], .task-status[data-status="awaiting-approval"]'), null, { timeout: 240000 }).catch(() => console.log('still running after 240s'));
  console.log('after approve, buttons:', await page.getByRole('button', { name: /approve|reject|undo/i }).evaluateAll((els) => els.map((e) => e.textContent)));
  console.log('patch panel:', (await page.locator('.asst').innerText()).match(/Waiting for approval[\s\S]{0,200}/)?.[0]?.replace(/\s+/g, ' '));
  const found = readdirSync(ws, { recursive: true }).map(String).filter((f) => f.endsWith('.excalidraw'));
  console.log('DIAGRAM files:', found);
  if (found[0]) {
    const scene = JSON.parse(readFileSync(join(ws, found[0]), 'utf8'));
    const texts = (scene.elements as any[]).filter((e) => e.type === 'text').map((e) => e.text);
    console.log('type:', scene.type, 'elements:', scene.elements.length, 'texts:', JSON.stringify(texts));
    const hit = ['server', 'login', 'repo', 'sender', 'client'].filter((w) => texts.some((t) => String(t).toLowerCase().includes(w)));
    console.log('real modules mentioned:', hit.join(','), `(${hit.length}/5)`);
  }
  console.log('DIAGRAM reply tail:\n', t3.slice(-600));
  await page.locator('.asst').screenshot({ path: join(base, 'final.png') });
  console.log('workspace:', ws, 'artifacts:', base);
  await app.close();
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
