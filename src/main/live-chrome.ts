// Live Chrome view (user-approved relaxation of R29 for this module only, see docs/CHANGELOG-DECISIONS.md 2026-11-17).
// A real headless Chrome in a throw-away, signed-out profile; its pages render here as screencast frames and receive forwarded
// mouse/keyboard input. No dependency: Chrome is driven over its loopback DevTools port with Node's built-in WebSocket.
//  - Loopback pages open freely. A top-level or frame navigation to any other origin is paused (Fetch domain) and needs a native
//    approval for that exact origin, once per session; refused requests fail. data/blob/about pass; file:, chrome: and the rest fail.
//  - Downloads are denied, at most MAX_CHROME_TABS tabs, one Chrome process, frames only while a tab is being viewed.
//  - Page content is untrusted and never reaches Node; only JPEG bytes and tab titles/urls go to the renderer.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppError } from './errors';
import { allowListEnv } from './process';
import { checkUrl } from './external-browser';
import type { ChromeFrame, ChromeInput, ChromeState } from '../shared/schemas/chrome';

const CHROME_PATHS = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
];
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
export const MAX_CHROME_TABS = 8;
const FRAME_GAP_MS = 66;
const KEYS: Record<string, number> = { Backspace: 8, Tab: 9, Enter: 13, Escape: 27, PageUp: 33, PageDown: 34, End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Delete: 46 };

export interface LiveChromeDeps {
  /** Native yes/no for a non-loopback origin. */
  confirm: (origin: string) => Promise<boolean>;
  onFrame: (f: ChromeFrame) => void;
  onState: (s: ChromeState) => void;
  chromePath?: string;
}

/** What a paused request may do: pass, ask the user, or fail. Pure, so it is unit-tested. */
export function gateUrl(raw: string, approved: ReadonlySet<string>): 'allow' | 'ask' | 'deny' {
  if (/^(about|data|blob):/i.test(raw)) return 'allow';
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return 'deny';
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'deny';
  if (u.username || u.password) return 'deny';
  return LOOPBACK.has(u.hostname) || approved.has(u.origin) ? 'allow' : 'ask';
}

// `ready` settles once the tab's Page/Fetch/Emulation setup is done; navigation must wait for it so the Fetch gate is on.
type Tab = { id: string; sessionId: string; title: string; url: string; width: number; height: number; ready: Promise<void> };
type Reply = { result?: any; error?: { message: string } };

export function createLiveChrome(deps: LiveChromeDeps) {
  const approved = new Set<string>();
  const tabs = new Map<string, Tab>();
  let proc: ChildProcess | null = null;
  let profile: string | null = null;
  let ws: WebSocket | null = null;
  let seq = 0;
  const pending = new Map<number, (m: Reply) => void>();
  let active: string | null = null;
  let streaming: string | null = null;
  let lastFrame = 0;
  let message: string | null = null;
  let starting: Promise<void> | null = null;

  const state = (): ChromeState => ({
    running: !!ws,
    tabs: [...tabs.values()].map((t) => ({ id: t.id, title: t.title.slice(0, 300), url: t.url.slice(0, 2048) })),
    active,
    message,
  });
  const emit = () => deps.onState(state());

  function send(method: string, params: object = {}, sessionId?: string): Promise<any> {
    return new Promise((res, rej) => {
      if (!ws) return rej(new AppError('NOT_FOUND', 'Chrome is not running'));
      const n = ++seq;
      const t = setTimeout(() => {
        pending.delete(n);
        rej(new AppError('PROVIDER_FAILED', `${method} timed out`));
      }, 20_000);
      pending.set(n, (m) => {
        clearTimeout(t);
        if (m.error) rej(new AppError('PROVIDER_FAILED', m.error.message));
        else res(m.result);
      });
      ws.send(JSON.stringify({ id: n, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  function cleanup() {
    const w = ws;
    ws = null;
    try {
      w?.close();
    } catch {
      /* already closed */
    }
    for (const f of pending.values()) f({ error: { message: 'Chrome closed' } });
    pending.clear();
    tabs.clear();
    active = null;
    streaming = null;
    const p = proc;
    const dir = profile;
    proc = null;
    profile = null;
    // Remove the profile once Chrome has exited: removing it right after kill() hit Windows file locks and left
    // orbyte-live-* dirs in %TEMP%.
    const rm = () => {
      if (!dir) return;
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      } catch {
        /* temp dir; best effort */
      }
    };
    if (p && p.exitCode === null && p.signalCode === null) {
      p.once('exit', rm);
      p.kill();
    } else rm();
  }

  function closed() {
    if (!ws) return;
    cleanup();
    message = 'Chrome closed.';
    emit();
  }

  async function launch(): Promise<string> {
    const exe = deps.chromePath ?? CHROME_PATHS.find((c) => existsSync(c));
    if (!exe) throw new AppError('NOT_FOUND', 'Chrome or Edge was not found');
    profile = mkdtempSync(join(tmpdir(), 'orbyte-live-'));
    proc = spawn(exe, [
      '--headless=new', `--user-data-dir=${profile}`, '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check',
      '--disable-extensions', '--disable-sync', '--disable-background-networking', '--disable-component-update', '--mute-audio', 'about:blank',
    ], { env: allowListEnv(process.env), stdio: 'ignore', windowsHide: true });
    proc.on('exit', closed);
    const portFile = join(profile, 'DevToolsActivePort');
    for (let i = 0; i < 100; i++) {
      if (existsSync(portFile)) {
        const [port, path] = readFileSync(portFile, 'utf8').split('\n');
        if (port && path) return `ws://127.0.0.1:${port.trim()}${path.trim()}`;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new AppError('PROVIDER_FAILED', 'Headless Chrome did not start');
  }

  async function gate(sessionId: string, p: { requestId: string; request: { url: string } }) {
    let verdict = gateUrl(p.request.url, approved);
    if (verdict === 'ask') {
      const origin = new URL(p.request.url).origin;
      if (await deps.confirm(origin)) {
        approved.add(origin);
        verdict = 'allow';
      } else {
        verdict = 'deny';
        message = `${origin} was not approved, so it was blocked.`;
        emit();
      }
    }
    try {
      if (verdict === 'allow') await send('Fetch.continueRequest', { requestId: p.requestId }, sessionId);
      else await send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'BlockedByClient' }, sessionId);
    } catch {
      /* tab closed meanwhile */
    }
  }

  async function stopFrames() {
    const t = streaming ? tabs.get(streaming) : null;
    streaming = null;
    if (t) await send('Page.stopScreencast', {}, t.sessionId).catch(() => {});
  }

  async function startFrames(id: string) {
    const t = tabs.get(id);
    if (!t || streaming === id) return;
    if (streaming) await stopFrames();
    streaming = id;
    await send('Page.bringToFront', {}, t.sessionId).catch(() => {});
    await send('Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: t.width, maxHeight: t.height, everyNthFrame: 1 }, t.sessionId).catch(() => {});
  }

  async function attach(targetId: string) {
    if (tabs.has(targetId)) return;
    if (tabs.size >= MAX_CHROME_TABS) {
      void send('Target.closeTarget', { targetId }).catch(() => {});
      return;
    }
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const ready = Promise.all([
      send('Page.enable', {}, sessionId),
      send('Fetch.enable', { patterns: [{ resourceType: 'Document' }] }, sessionId),
      send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false }, sessionId),
    ]).then(
      () => {},
      () => {},
    );
    const t: Tab = { id: targetId, sessionId, title: '', url: '', width: 1100, height: 700, ready };
    tabs.set(targetId, t);
    await ready;
    if (!active || !tabs.has(active)) active = targetId;
    emit();
    if (active === targetId) void startFrames(targetId);
  }

  function onMessage(raw: string) {
    let m: any;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)!(m);
      pending.delete(m.id);
      return;
    }
    switch (m.method) {
      case 'Target.targetCreated':
        if (m.params.targetInfo.type === 'page') void attach(m.params.targetInfo.targetId).catch(() => {});
        break;
      case 'Target.targetInfoChanged': {
        const t = tabs.get(m.params.targetInfo.targetId);
        if (t) {
          t.title = String(m.params.targetInfo.title ?? '');
          t.url = String(m.params.targetInfo.url ?? '');
          emit();
        }
        break;
      }
      case 'Target.targetDestroyed':
        if (tabs.delete(m.params.targetId)) {
          if (active === m.params.targetId) {
            active = [...tabs.keys()][0] ?? null;
            streaming = null;
            if (active) void startFrames(active);
          }
          emit();
        }
        break;
      case 'Fetch.requestPaused':
        void gate(m.sessionId, m.params);
        break;
      case 'Page.screencastFrame': {
        const sid = m.sessionId as string;
        void send('Page.screencastFrameAck', { sessionId: m.params.sessionId }, sid).catch(() => {});
        const t = [...tabs.values()].find((x) => x.sessionId === sid);
        const now = Date.now();
        if (t && t.id === streaming && now - lastFrame >= FRAME_GAP_MS) {
          lastFrame = now;
          deps.onFrame({ tabId: t.id, data: String(m.params.data), width: t.width, height: t.height });
        }
        break;
      }
    }
  }

  async function ensure() {
    if (ws) return;
    starting ??= (async () => {
      try {
        message = null;
        const url = await launch();
        const sock = new WebSocket(url);
        await new Promise<void>((res, rej) => {
          sock.onopen = () => res();
          sock.onerror = () => rej(new AppError('PROVIDER_FAILED', 'Could not reach headless Chrome'));
        });
        sock.onmessage = (e) => onMessage(String(e.data));
        sock.onclose = () => {
          if (ws === sock) closed();
        };
        ws = sock;
        await send('Browser.setDownloadBehavior', { behavior: 'deny' }).catch(() => {});
        await send('Target.setDiscoverTargets', { discover: true });
        // Chrome does not always push title changes, so refresh titles and addresses once a second while it runs.
        const sock2 = ws;
        const poll = setInterval(() => {
          if (ws !== sock2) return clearInterval(poll);
          void send('Target.getTargets')
            .then((r: { targetInfos: { targetId: string; title?: string; url?: string }[] }) => {
              let changed = false;
              for (const i of r.targetInfos) {
                const t = tabs.get(i.targetId);
                if (!t) continue;
                const title = String(i.title ?? '');
                const url = String(i.url ?? '');
                if (t.title !== title || t.url !== url) {
                  t.title = title;
                  t.url = url;
                  changed = true;
                }
              }
              if (changed) emit();
            })
            .catch(() => {});
        }, 1000);
      } catch (e) {
        cleanup();
        throw e;
      } finally {
        starting = null;
      }
    })();
    await starting;
  }

  const tab = (id?: string): Tab => {
    const t = tabs.get(id ?? active ?? '');
    if (!t) throw new AppError('NOT_FOUND', 'No such tab');
    return t;
  };

  const withScheme = (raw: string) => checkUrl(raw.includes('://') ? raw : `http://${raw}`);

  async function waitForTab(id: string) {
    for (let i = 0; i < 50 && !tabs.has(id); i++) await new Promise((r) => setTimeout(r, 50));
  }

  async function open(url?: string): Promise<ChromeState> {
    const u = url ? withScheme(url) : null;
    await ensure();
    // Chrome starts with one about:blank page that discovery reports a moment later; wait for it instead of opening a second.
    for (let i = 0; i < 40 && !tabs.size; i++) await new Promise((r) => setTimeout(r, 50));
    if (!tabs.size) {
      const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
      await waitForTab(targetId);
    }
    // The tab is in `tabs` as soon as it is attached, but `active` is set only after its setup finishes; navigating
    // before then threw "No such tab" (and would skip the Fetch gate), so wait for that setup first.
    const first = tabs.get(active ?? '') ?? [...tabs.values()][0];
    if (first) await first.ready;
    if (u) await send('Page.navigate', { url: u.href }, tab(active ?? first?.id).sessionId);
    return state();
  }

  async function tabAction(action: 'new' | 'select' | 'close', id?: string, url?: string): Promise<ChromeState> {
    await ensure();
    if (action === 'new') {
      if (tabs.size >= MAX_CHROME_TABS) throw new AppError('VALIDATION', `At most ${MAX_CHROME_TABS} tabs.`);
      const u = url ? withScheme(url) : null;
      const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
      await waitForTab(targetId);
      await tab(targetId).ready;
      active = targetId;
      emit();
      await startFrames(targetId);
      if (u) await send('Page.navigate', { url: u.href }, tab(targetId).sessionId);
    } else if (action === 'select') {
      const t = tab(id);
      active = t.id;
      emit();
      await startFrames(t.id);
    } else {
      await send('Target.closeTarget', { targetId: tab(id).id });
    }
    return state();
  }

  async function go(raw: string): Promise<ChromeState> {
    const u = withScheme(raw);
    await send('Page.navigate', { url: u.href }, tab().sessionId);
    return state();
  }

  async function nav(action: 'back' | 'forward' | 'reload'): Promise<ChromeState> {
    const t = tab();
    if (action === 'reload') await send('Page.reload', {}, t.sessionId);
    else {
      const h = await send('Page.getNavigationHistory', {}, t.sessionId);
      const e = h.entries[h.currentIndex + (action === 'back' ? -1 : 1)];
      if (e) await send('Page.navigateToHistoryEntry', { entryId: e.id }, t.sessionId);
    }
    return state();
  }

  async function input(i: ChromeInput): Promise<void> {
    const t = tab();
    const s = t.sessionId;
    if (i.kind === 'resize') {
      t.width = i.width;
      t.height = i.height;
      await send('Emulation.setDeviceMetricsOverride', { width: i.width, height: i.height, deviceScaleFactor: 1, mobile: false }, s);
      if (streaming === t.id) {
        await stopFrames();
        await startFrames(t.id);
      }
    } else if (i.kind === 'mouse') {
      const type = i.type === 'move' ? 'mouseMoved' : i.type === 'down' ? 'mousePressed' : 'mouseReleased';
      await send('Input.dispatchMouseEvent', { type, x: i.x, y: i.y, button: i.type === 'move' ? 'none' : (i.button ?? 'left'), clickCount: i.type === 'move' ? 0 : (i.clicks ?? 1), modifiers: i.modifiers ?? 0 }, s);
    } else if (i.kind === 'wheel') {
      await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: i.x, y: i.y, deltaX: i.dx, deltaY: i.dy }, s);
    } else {
      const mods = i.modifiers ?? 0; // CDP bits: 1 alt, 2 ctrl, 4 meta, 8 shift
      const printable = [...i.key].length === 1 && !(mods & 6);
      const vk = KEYS[i.key] ?? (printable ? i.key.toUpperCase().charCodeAt(0) : 0);
      const text = i.key === 'Enter' ? '\r' : printable ? i.key : undefined;
      if (i.type === 'down') await send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key: i.key, code: i.code ?? '', windowsVirtualKeyCode: vk, modifiers: mods, ...(text ? { text } : {}) }, s);
      else await send('Input.dispatchKeyEvent', { type: 'keyUp', key: i.key, code: i.code ?? '', windowsVirtualKeyCode: vk, modifiers: mods }, s);
    }
  }

  return {
    open,
    tab: tabAction,
    go,
    nav,
    input,
    state,
    stop: async () => {
      cleanup();
      message = null;
      emit();
      return state();
    },
    dispose: cleanup,
  };
}
