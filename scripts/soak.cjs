// Phase 10 soak + packaged smoke. Usage: node scripts/soak.cjs <path to Orbyte.exe> [minutes=30]
// Launches the given build with a throw-away user-data dir and workspace, cycles terminals and page reloads,
// and samples the whole process tree's working set and CPU. Exits 1 on crash or a failed smoke step.
const { _electron: electron } = require('@playwright/test');
const { mkdtempSync, mkdirSync, writeFileSync } = require('fs');
const { tmpdir } = require('os');
const { join } = require('path');
const { execFileSync } = require('child_process');
const exe = process.argv[2];
const minutes = Number(process.argv[3] ?? 30);
if (!exe) throw new Error('usage: node scripts/soak.cjs <Orbyte.exe> [minutes]');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const base = mkdtempSync(join(tmpdir(), 'orbyte-soak-'));
  const ws = join(base, 'f'); mkdirSync(ws); writeFileSync(join(ws, 'a.txt'), 'x'); execFileSync('git', ['init', '-q'], { cwd: ws });
  const env = { ...process.env, ORBYTE_USER_DATA_DIR: join(base, 'ud'), ORBYTE_E2E_WORKSPACE: ws };
  delete env.ELECTRON_RUN_AS_NODE; delete env.ELECTRON_RENDERER_URL;
  const t0 = Date.now();
  // Packaged builds ignore ORBYTE_* test env vars on purpose, so only --user-data-dir is passed.
  const app = await electron.launch({ executablePath: exe, args: ['--user-data-dir=' + join(base, 'ud')], env });
  let crashed = false; let closing = false; app.on('close', () => { if (!closing) crashed = true; });
  const page = await app.firstWindow(); await page.waitForSelector('.workbench');
  const startupMs = Date.now() - t0;
  // The packaged build has no e2e backdoor, so stub the native folder picker from the test side only.
  const openWs = async () => { await app.evaluate(({ dialog }, w) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [w] }); }, ws); await page.getByRole('button', { name: 'Open folder' }).click(); await page.waitForSelector('.explorer-root'); };
  await openWs();
  const metrics = () => app.evaluate(({ app }) => { const m = app.getAppMetrics(); return { n: m.length, mb: Math.round(m.reduce((a, x) => a + x.memory.workingSetSize, 0) / 1024), cpu: +m.reduce((a, x) => a + x.cpu.percentCPUUsage, 0).toFixed(2) }; });
  // Smoke: a terminal runs a command and is killed.
  const term = await page.evaluate(async () => { const t = await window.orbyte.terminal.create({ cols: 80, rows: 24 }); return t; });
  const idOf = (r) => (r && r.ok && r.data ? r.data.id : null);
  const id = idOf(term);
  if (id == null) throw new Error('terminal create returned ' + JSON.stringify(term));
  await page.evaluate((i) => window.orbyte.terminal.kill({ id: i }), id);
  console.log(JSON.stringify({ smoke: 'ok', startupMs }));
  const samples = []; const end = Date.now() + minutes * 60_000; let cycles = 0;
  while (Date.now() < end && !crashed) {
    const ids = [];
    for (let k = 0; k < 3; k++) { const r = await page.evaluate(() => window.orbyte.terminal.create({ cols: 80, rows: 24 })); ids.push(idOf(r)); }
    await sleep(2000);
    for (const i of ids) await page.evaluate((x) => window.orbyte.terminal.kill({ id: x }), i);
    cycles++;
    if (cycles % 15 === 0) { await page.reload(); await page.waitForSelector('.workbench'); await openWs(); }
    await sleep(25_000);
    const heap = { mainHeapMb: await app.evaluate(() => Math.round(process.memoryUsage().heapUsed / 1048576)), rendHeapMb: await page.evaluate(() => Math.round((performance.memory ? performance.memory.usedJSHeapSize : 0) / 1048576)) };
    samples.push({ min: +((Date.now() - t0) / 60000).toFixed(1), ...(await metrics()), ...heap });
    if (samples.length % 6 === 0) console.log(JSON.stringify(samples[samples.length - 1]));
  }
  const avg = (a) => Math.round(a.reduce((s, x) => s + x.mb, 0) / a.length);
  const k = Math.max(1, Math.floor(samples.length / 5));
  const out = { crashed, cycles, samples: samples.length, firstMb: avg(samples.slice(0, k)), lastMb: avg(samples.slice(-k)), peakMb: Math.max(...samples.map((s) => s.mb)), maxCpu: Math.max(...samples.map((s) => s.cpu)), mainHeapFirst: samples[0] && samples[0].mainHeapMb, mainHeapLast: samples.length && samples[samples.length - 1].mainHeapMb, rendHeapFirst: samples[0] && samples[0].rendHeapMb, rendHeapLast: samples.length && samples[samples.length - 1].rendHeapMb, procs: samples.length ? samples[samples.length - 1].n : 0 };
  console.log(JSON.stringify({ result: out }));
  const wasCrashed = crashed; closing = true;
  if (!wasCrashed) await app.close();
  process.exit(wasCrashed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
