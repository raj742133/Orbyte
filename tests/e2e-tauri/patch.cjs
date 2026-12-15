// Runs the Electron E2E specs against the Tauri build (rust/app): `_electron.launch` starts orbyte.exe with the
// WebView2 DevTools port open and connects Playwright over CDP. Loaded with NODE_OPTIONS=--require in every worker.
// Main-process `app.evaluate` calls cannot run here (there is no Node main process); the one pattern the specs use
// in teardown (destroy all windows) is honoured by killing the app, anything else throws so the test reports it.
const { spawn, execFileSync } = require('node:child_process');
const { join, resolve } = require('node:path');
const net = require('node:net');
const pw = require('playwright-core');

const EXE = resolve(__dirname, '..', '..', 'rust', 'target', 'debug', 'orbyte.exe');

function freePort() {
  return new Promise((ok, fail) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => ok(port));
    });
    s.on('error', fail);
  });
}

async function waitForCdp(port, child, logs, ms = 30_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (child.exitCode !== null) throw new Error(`orbyte.exe exited early (code ${child.exitCode}): ${logs.join('').slice(-800)}`);
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('WebView2 DevTools port did not open: ' + logs.join('').slice(-800));
}

function killTree(pid) {
  try {
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
  } catch {}
}

pw._electron.launch = async function launch(options = {}) {
  const port = await freePort();
  const env = { ...(options.env || process.env) };
  env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = `--remote-debugging-port=${port}`;
  // WebView2 does not start with a different USERPROFILE: hand the test's home to the app as ORBYTE_E2E_HOME instead.
  if (env.USERPROFILE && env.USERPROFILE !== process.env.USERPROFILE) {
    env.ORBYTE_E2E_HOME = env.USERPROFILE;
    env.USERPROFILE = process.env.USERPROFILE;
    if (process.env.HOME) env.HOME = process.env.HOME;
    else delete env.HOME;
  }
  const child = spawn(EXE, [], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: false });
  const logs = [];
  child.stdout.on('data', (d) => logs.push(String(d)));
  child.stderr.on('data', (d) => logs.push(String(d)));
  await waitForCdp(port, child, logs);
  const browser = await pw.chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const isMain = (p) => /^https?:\/\/tauri\.localhost\//.test(p.url());
  const pages = () => browser.contexts().flatMap((c) => c.pages());
  let closed = false;
  const app = {
    _tauri: true,
    process: () => child,
    logs: () => logs.join(''),
    windows: () => pages().filter(isMain),
    async firstWindow() {
      const end = Date.now() + 30_000;
      while (Date.now() < end) {
        const p = pages().find(isMain);
        if (p) return p;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error('main window did not appear');
    },
    async evaluate(fn) {
      const src = String(fn);
      if (/getAllWindows\(\)\.forEach\(\(w\) => w\.destroy\(\)\)/.test(src)) {
        await app.close();
        return undefined;
      }
      throw new Error('app.evaluate (Electron main process) is not available in the Tauri build: ' + src.slice(0, 120));
    },
    async close() {
      if (closed) return;
      closed = true;
      await browser.close().catch(() => undefined);
      // Close the window first (like Electron's app.close) so WebView2 flushes localStorage; force only if it hangs.
      try {
        execFileSync('taskkill', ['/PID', String(child.pid)], { stdio: 'ignore' });
      } catch {}
      const end = Date.now() + 8_000;
      while (child.exitCode === null && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
      killTree(child.pid);
    },
    on() {
      return app;
    },
  };
  return app;
};

module.exports = { EXE };
void join;
