// Live Preview (Phase 6). Runs the project's `dev` script, finds the loopback URL it prints, proves the port
// belongs to the process tree Orbyte started, then shows it in an isolated window. Dev-server output and page
// content are untrusted. Windows-only verification; elsewhere it fails honestly instead of guessing.
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { BrowserWindow, session as electronSession, WebContentsView } from 'electron';
import { AppError } from './errors';
import { cleanEnv, defaultNpm } from './proof';
import { checkOwnership, createDiagBuffer, extractLocalTarget, isAllowedRequest, parseNetstat, type LocalTarget } from './preview-core';
import { descendants, killTree, processTable, run, TASKKILL } from './process';
import { hardenSession, hardenWebContents } from './window';
import type { Workspace } from './workspace';
import type { Handlers } from './ipc/router';
import type { PreviewStatus } from '../shared/schemas/preview';

const NETSTAT = join(dirname(TASKKILL), 'netstat.exe');
const START_TIMEOUT_MS = 60_000;
const POLL_MS = 500;

export interface PreviewDeps {
  workspace: () => Workspace | null;
  redact: (s: string) => string;
}

export function createPreview(deps: PreviewDeps) {
  const diag = createDiagBuffer(deps.redact);
  let state: PreviewStatus['state'] = 'idle';
  let origin: string | null = null;
  let message: string | null = null;
  let warnings: string[] = [];
  let child: ReturnType<typeof spawn> | null = null;
  let win: BrowserWindow | null = null;
  let wcRef: Electron.WebContents | null = null;
  let timer: NodeJS.Timeout | null = null;
  let generation = 0;
  /** True while the preview's own view is being built, so the app-wide hardening (own origin only) is skipped. */
  let creating = false;

  const fail = (why: string) => {
    state = 'failed';
    message = why;
  };

  /** Tear down and report failure, unless a stop/new start happened meanwhile (teardown bumps the generation once). */
  async function failAfterTeardown(gen: number, why: string) {
    await teardown();
    if (generation === gen + 1) fail(why);
  }

  async function teardown() {
    generation++;
    if (timer) clearTimeout(timer);
    timer = null;
    const w = win;
    win = null;
    wcRef = null;
    if (w && !w.isDestroyed()) w.destroy();
    const c = child;
    child = null;
    if (c?.pid) await killTree(c.pid).catch(() => undefined);
  }

  function openView(target: LocalTarget) {
    const ses = electronSession.fromPartition(`orbyte-preview-${Math.random().toString(36).slice(2)}`);
    hardenSession(ses);
    ses.webRequest.onBeforeRequest((d, cb) => {
      const ok = isAllowedRequest(d.url, target.origin);
      if (!ok) diag.push('blocked', `Blocked request to ${d.url}`);
      cb({ cancel: !ok });
    });
    creating = true;
    try {
      const own = new BrowserWindow({ width: 1000, height: 720, title: 'Orbyte Preview', autoHideMenuBar: true });
      win = own;
      const view = new WebContentsView({
        webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false },
      });
      win.contentView.addChildView(view);
      const fit = () => {
        if (!win || win.isDestroyed()) return;
        const [w, h] = win.getContentSize();
        view.setBounds({ x: 0, y: 0, width: w ?? 0, height: h ?? 0 });
      };
      fit();
      win.on('resize', fit);
      // Only a user-initiated close stops the preview; teardown() clears `win` first, so its own destroy is ignored
      // (otherwise it would race the failure state set after a dev-server exit).
      own.on('closed', () => {
        if (win !== own) return;
        win = null;
        if (state === 'ready') void stop();
      });
      const wc = view.webContents;
      wcRef = wc;
      hardenWebContents(wc, [target.origin]);
      wc.on('console-message', (event) => diag.push(event.level === 'error' ? 'error' : 'console', event.message));
      wc.on('did-fail-load', (_e, code, desc, url) => {
        if (code !== -3) diag.push('load-failed', `${desc} (${code}) ${url}`);
      });
      wc.on('render-process-gone', (_e, d) => diag.push('crashed', `Renderer gone: ${d.reason}`));
      void wc.loadURL(target.origin).catch((e: unknown) => diag.push('load-failed', e instanceof Error ? e.message : String(e)));
    } finally {
      creating = false;
    }
  }

  async function start(): Promise<PreviewStatus> {
    if (state === 'starting' || state === 'ready') return status();
    const ws = deps.workspace();
    if (!ws) throw new AppError('NO_WORKSPACE', 'Open a folder first.');
    if (process.platform !== 'win32') throw new AppError('NOT_FOUND', 'Live Preview port verification is only implemented on Windows.');
    state = 'starting'; // claim synchronously so a second start during the awaits below returns instead of double-spawning
    let dev: unknown;
    try {
      dev = (JSON.parse(await readFile(join(ws.root, 'package.json'), 'utf8')) as { scripts?: Record<string, unknown> }).scripts?.['dev'];
    } catch {
      state = 'idle';
      throw new AppError('NOT_FOUND', 'package.json could not be read.');
    }
    if (typeof dev !== 'string') {
      state = 'idle';
      throw new AppError('NOT_FOUND', 'This project has no "dev" script.');
    }
    const npm = defaultNpm();
    if (!npm) {
      state = 'idle';
      throw new AppError('NOT_FOUND', 'npm could not be located.');
    }

    diag.clear();
    warnings = [];
    origin = null;
    message = null;
    const gen = ++generation;
    const c = spawn(npm.file, [...npm.args, 'run', 'dev'], { cwd: ws.root, env: cleanEnv(process.env), shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    child = c;
    let target: LocalTarget | null = null;
    let buf = '';
    const onData = (d: Buffer) => {
      const lines = (buf + d.toString('utf8')).split(/\r?\n/);
      buf = (lines.pop() ?? '').slice(-2000);
      for (const line of lines) {
        if (line.trim()) diag.push('server', line);
        target ??= extractLocalTarget(line);
      }
    };
    c.stdout?.on('data', onData);
    c.stderr?.on('data', onData);
    c.on('error', (e) => gen === generation && void failAfterTeardown(gen, `Could not start: ${e.message}`));
    c.on('exit', (code) => {
      if (gen !== generation) return;
      const wasReady = state === 'ready';
      void failAfterTeardown(gen, `The dev server exited (code ${code ?? 'unknown'})${wasReady ? ' while the preview was open; the window was closed.' : ' before the preview was ready.'}`);
    });

    const t0 = Date.now();
    const poll = async () => {
      if (gen !== generation) return;
      if (Date.now() - t0 > START_TIMEOUT_MS) return void failAfterTeardown(gen, 'No verified loopback server appeared within 60 seconds.');
      const t = target as LocalTarget | null;
      if (t && c.pid) {
        try {
          const [net, table] = await Promise.all([run(NETSTAT, ['-ano', '-p', 'TCP'], { timeoutMs: 10_000 }), processTable()]);
          const own = checkOwnership(parseNetstat(net.stdout), t.port, new Set([c.pid, ...descendants(c.pid, table)]));
          if (gen !== generation) return;
          if (own.ok) {
            if (own.exposed) warnings.push(`The dev server also listens beyond loopback on port ${t.port}; other machines may reach it.`);
            origin = t.origin;
            state = 'ready';
            openView(t);
            return;
          }
          if (/did not start/.test(own.reason)) {
            return void failAfterTeardown(gen, own.reason);
          }
        } catch {
          /* netstat hiccup: try again until the timeout */
        }
      }
      timer = setTimeout(() => void poll(), POLL_MS);
    };
    timer = setTimeout(() => void poll(), POLL_MS);
    return status();
  }

  async function stop(): Promise<PreviewStatus> {
    await teardown();
    state = 'idle';
    origin = null;
    return status();
  }

  function status(): PreviewStatus {
    const d = diag.snapshot();
    const h = wcRef && !wcRef.isDestroyed() ? wcRef.navigationHistory : null;
    return { state, origin, message, warnings: warnings.slice(), diagnostics: d.items, dropped: d.dropped, canGoBack: h?.canGoBack() ?? false, canGoForward: h?.canGoForward() ?? false };
  }

  /** Resizes the preview window to a common device size so responsive layouts can be checked. */
  function device(d: 'desktop' | 'tablet' | 'mobile'): PreviewStatus {
    const size = { desktop: [1000, 720], tablet: [768, 1024], mobile: [375, 812] }[d] as [number, number];
    if (win && !win.isDestroyed()) win.setContentSize(size[0], size[1]);
    return status();
  }

  /** History moves and reload of the preview page. Navigation stays inside the allowed origin (hardenWebContents). */
  function nav(action: 'back' | 'forward' | 'reload'): PreviewStatus {
    const wc = wcRef && !wcRef.isDestroyed() ? wcRef : null;
    if (wc) {
      if (action === 'reload') wc.reload();
      else if (action === 'back' && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
      else if (action === 'forward' && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
    }
    return status();
  }

  return {
    start,
    stop,
    status,
    nav,
    device,
    shutdown: teardown,
    get creating() {
      return creating;
    },
    get active() {
      return state === 'starting' || state === 'ready';
    },
  };
}

export function previewHandlers(p: ReturnType<typeof createPreview>): Pick<Handlers, 'preview:start' | 'preview:stop' | 'preview:status' | 'preview:nav' | 'preview:device'> {
  return { 'preview:start': () => p.start(), 'preview:stop': () => p.stop(), 'preview:status': () => p.status(), 'preview:nav': (a) => p.nav(a.action), 'preview:device': (a) => p.device(a.device) };
}
