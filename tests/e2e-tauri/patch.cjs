// Runs the Electron E2E specs against the Tauri build (rust/app): `_electron.launch` starts orbyte.exe with the
// WebView2 DevTools port open and connects Playwright over CDP. Loaded with NODE_OPTIONS=--require in every worker.
// Main-process `app.evaluate` calls cannot run here (there is no Node main process); the one pattern the specs use
// in teardown (destroy all windows) is honoured by killing the app, anything else throws so the test reports it.
const { spawn, execFileSync } = require('node:child_process');
const { resolve } = require('node:path');
const net = require('node:net');
const http = require('node:http');
const pw = require('playwright-core');

// ORBYTE_TAURI_EXE: test another build (e.g. the installed release); release builds have no E2E hooks, so only specs
// that need none (tests/e2e-tauri/shell-tauri.spec.ts) apply there.
const EXE = process.env.ORBYTE_TAURI_EXE || resolve(__dirname, '..', '..', 'rust', 'target', 'debug', 'orbyte.exe');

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

// A stand-in for Electron's main-process modules, so `app.evaluate(({ ipcMain, BrowserWindow, dialog }) => ...)` in the
// specs runs here in Node against the Tauri app's debug-only E2E hooks (rust/app/src/e2e.rs):
// - ipcMain.handle/removeHandler: the page's bridge sends those channels to this process instead of Rust;
// - dialog.showMessageBox: native confirms in the app ask this process for the button;
// - BrowserWindow: windows and child webviews (send, executeJavaScript, getURL, bounds, setSize, destroy).
// State on globalThis lives in this process, as it lived in Electron's main process.
function makeMain(ctx) {
  const handlers = new Map();
  const pending = [];
  const later = (p) => pending.push(Promise.resolve(p).catch(() => undefined));
  let inputs = Promise.resolve();
  const ipcMain = {
    handle(channel, fn) {
      handlers.set(channel, fn);
    },
    removeHandler(channel) {
      handlers.delete(channel);
    },
  };
  const dialog = {};
  const e2e = (action, arg) => ctx.page.evaluate(([a, g]) => window.__TAURI_INTERNALS__.invoke('e2e', { action: a, arg: g }), [action, arg ?? null]);
  const mainJs = async (code) => {
    const cdp = await ctx.cdp();
    const r = await cdp.send('Runtime.evaluate', { expression: code, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'script failed');
    return r.result.value;
  };
  // Electron keyCode names -> Windows virtual-key codes.
  const vkOf = (k) => {
    if (/^[A-Za-z0-9]$/.test(k)) return k.toUpperCase().charCodeAt(0);
    const f = /^F(\d{1,2})$/.exec(k);
    if (f) return 0x6f + Number(f[1]);
    return { Tab: 0x09, Escape: 0x1b, Left: 0x25, Right: 0x27, PageUp: 0x21, PageDown: 0x22 }[k] ?? 0;
  };
  async function snapshot() {
    const [wins, views] = await Promise.all([e2e('windows'), e2e('views')]);
    const fakeView = (v) => ({
      webContents: {
        getURL: () => v.url,
        executeJavaScript: (code) => e2e('eval', { label: v.label, code }),
        // In order: a press must reach the page before its release.
        // Keys go in as real keyboard input (the app takes its shortcuts before the page); keyUp is part of the press.
        sendInputEvent: (ev) =>
          later(
            (inputs = inputs.then(() =>
              ev.type === 'keyDown'
                ? e2e('osKey', { label: v.label, vk: vkOf(ev.keyCode), ctrl: (ev.modifiers ?? []).includes('control'), shift: (ev.modifiers ?? []).includes('shift'), alt: (ev.modifiers ?? []).includes('alt') })
                : ev.type === 'keyUp'
                  ? undefined
                  : e2e('mouse', { label: v.label, type: ev.type, x: ev.x, y: ev.y }),
            )),
          ),
        focus: () => undefined,
      },
      getVisible: () => v.visible,
      getBounds: () => ({ x: v.x, y: v.y, width: v.width, height: v.height }),
    });
    const byLabel = new Map();
    for (const w of wins) {
      const isMain = w.label === 'main';
      const kids = views.filter((v) => v.window === w.label).map(fakeView);
      const own = !isMain ? kids[0] : undefined;
      const fw = {
        title: isMain ? 'Orbyte' : w.title,
        isDestroyed: () => false,
        isFocused: () => w.focused,
        focus: () => undefined,
        getBounds: () => ({ x: 0, y: 0, width: w.width, height: w.height }),
        setSize: (width, height) => later(e2e('setSize', { label: w.label, width, height })),
        focus: () => later(e2e('focus', { label: w.label })),
        setContentSize: (width, height) => later(e2e('setSize', { label: w.label, width, height })),
        destroy: () => later(isMain ? ctx.app.close() : e2e('closeWindow', { label: w.label })),
        close: () => later(isMain ? ctx.app.close() : e2e('closeWindow', { label: w.label })),
        getParentWindow: () => (isMain ? null : byLabel.get('main') ?? null),
        contentView: { children: kids },
        webContents: isMain
          ? {
              getURL: () => ctx.page.url(),
              send: (event, payload) => later(ctx.page.evaluate(([e, p]) => window.__orbyteE2e?.emit(e, p), [event, payload])),
              setZoomFactor: (factor) => later(e2e('zoom', { label: 'main', factor })),
              executeJavaScript: (code) => mainJs(code),
            }
          : { getURL: () => own?.webContents.getURL() ?? w.url, send: () => undefined, executeJavaScript: (code) => (own ? own.webContents.executeJavaScript(code) : Promise.resolve(undefined)) },
      };
      byLabel.set(w.label, fw);
    }
    const all = [byLabel.get('main'), ...[...byLabel.entries()].filter(([l]) => l !== 'main').map(([, w]) => w)].filter(Boolean);
    return all;
  }
  return {
    handlers,
    dialog,
    async run(fn, arg) {
      let windows = [];
      if (/BrowserWindow/.test(String(fn))) windows = await snapshot();
      const BrowserWindow = { getAllWindows: () => windows, getFocusedWindow: () => windows[0] ?? null };
      const out = await fn({ ipcMain, dialog, BrowserWindow, app: { isPackaged: false } }, arg);
      while (pending.length) await pending.shift();
      return out;
    },
  };
}

// Native confirm dialogs of the app, answered by the spec's dialog.showMessageBox (default: the first button, as the
// Electron E2E build answers yes).
function dialogServer(getMain) {
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', async () => {
      let response = 0;
      try {
        const a = JSON.parse(body || '{}');
        const main = getMain();
        if (main && typeof main.dialog.showMessageBox === 'function') {
          const opts = { type: a.type || a.kind || 'question', message: a.message || '', detail: a.detail || '', buttons: a.buttons || [a.ok || 'OK', 'Cancel'], defaultId: a.defaultId ?? 1, cancelId: a.cancelId ?? 1 };
          const r = await main.dialog.showMessageBox(undefined, opts);
          response = typeof r === 'number' ? r : (r?.response ?? 1);
        }
      } catch {
        response = 1;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ response }));
    });
  });
  return new Promise((ok) => srv.listen(0, '127.0.0.1', () => ok(srv)));
}

pw._electron.launch = async function launch(options = {}) {
  const port = await freePort();
  const env = { ...(options.env || process.env) };
  env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = `--remote-debugging-port=${port}`;
  // Debug builds take the port for the main window only (the Live Preview opens its own); release builds use the variable.
  env.ORBYTE_E2E_CDP_PORT = String(port);
  env.ORBYTE_E2E_HOOKS = '1';
  // WebView2 does not start with a different USERPROFILE: hand the test's home to the app as ORBYTE_E2E_HOME instead.
  if (env.USERPROFILE && env.USERPROFILE !== process.env.USERPROFILE) {
    env.ORBYTE_E2E_HOME = env.USERPROFILE;
    env.USERPROFILE = process.env.USERPROFILE;
    if (process.env.HOME) env.HOME = process.env.HOME;
    else delete env.HOME;
  }
  let main = null;
  const dlg = await dialogServer(() => main);
  env.ORBYTE_E2E_DIALOG_URL = `http://127.0.0.1:${dlg.address().port}`;
  const child = spawn(EXE, [], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: false });
  const logs = [];
  child.stdout.on('data', (d) => logs.push(String(d)));
  child.stderr.on('data', (d) => logs.push(String(d)));
  await waitForCdp(port, child, logs);
  const browser = await pw.chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  // The built UI, or the Vite dev server of a dev build (npm run dev:tauri).
  const isMain = (p) => /^(https?:\/\/tauri\.localhost|http:\/\/localhost:5173)\//.test(p.url());
  const pages = () => browser.contexts().flatMap((c) => c.pages());
  let closed = false;
  let page = null;
  let cdpSession = null;
  const ctx = {
    get page() {
      return page;
    },
    async cdp() {
      cdpSession ??= await page.context().newCDPSession(page);
      return cdpSession;
    },
    app: null,
  };
  const app = {
    _tauri: true,
    process: () => child,
    logs: () => logs.join(''),
    windows: () => pages().filter(isMain),
    async firstWindow() {
      const end = Date.now() + 30_000;
      while (Date.now() < end) {
        const p = pages().find(isMain);
        if (p) {
          if (!page) {
            page = p;
            await p.exposeBinding('__orbyteE2eCall', async (_src, channel, arg) => {
              const h = main.handlers.get(channel);
              if (!h) return { __orbyteE2ePass: true };
              return await h({ sender: null }, arg);
            });
          }
          return p;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error('main window did not appear');
    },
    async evaluate(fn, arg) {
      if (closed) return undefined;
      if (!page) await app.firstWindow();
      return main.run(fn, arg);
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
      dlg.close();
    },
    on() {
      return app;
    },
  };
  ctx.app = app;
  main = makeMain(ctx);
  return app;
};

module.exports = { EXE };
