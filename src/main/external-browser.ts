// Optional headless system Chrome for reading pages outside the loopback preview. Approved by the user for item 4 (R29 relaxed
// for this module only). No dependency: Chrome is driven over its loopback DevTools port with Node's built-in WebSocket.
//  - Separate from the preview: own process, own throw-away profile, no extensions, no sync, no Orbyte cookies or credentials.
//  - Only http(s) URLs. Anything not loopback needs the injected `confirm` to say yes for that exact origin, every session.
//  - Output is untrusted page text, capped. Nothing here reaches Node or the renderer.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppError } from './errors';
import { allowListEnv } from './process';

const CHROME_PATHS = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
];
const MAX_TEXT = 40_000;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

export interface ExternalBrowserDeps {
  /** Asked once per non-loopback origin; false refuses. */
  confirm: (origin: string) => Promise<boolean>;
  chromePath?: string;
}

export interface ExternalPage {
  url: string;
  title: string;
  /** Untrusted page text, capped. */
  text: string;
  truncated: boolean;
}

export function checkUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new AppError('VALIDATION', 'Not a valid URL');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new AppError('VALIDATION', 'Only http and https URLs can be opened');
  if (u.username || u.password) throw new AppError('VALIDATION', 'URLs with credentials are refused');
  return u;
}

export function createExternalBrowser(deps: ExternalBrowserDeps) {
  const allowed = new Set<string>();
  let proc: ChildProcess | null = null;
  let profile: string | null = null;

  function chrome(): string {
    const p = deps.chromePath ?? CHROME_PATHS.find((c) => existsSync(c));
    if (!p) throw new AppError('NOT_FOUND', 'Chrome or Edge was not found');
    return p;
  }

  async function approve(u: URL) {
    if (LOOPBACK.has(u.hostname) || allowed.has(u.origin)) return;
    if (!(await deps.confirm(u.origin))) throw new AppError('PERMISSION_DENIED', `Opening ${u.origin} was not approved`);
    allowed.add(u.origin);
  }

  // Waits for Chrome to exit before removing its profile: removing it right after kill() hit Windows file locks and
  // left orbyte-ext-* dirs in %TEMP%.
  async function cleanup(): Promise<void> {
    const p = proc;
    const dir = profile;
    proc = null;
    profile = null;
    if (p && p.exitCode === null && p.signalCode === null) {
      const exited = new Promise<void>((r) => p.once('exit', () => r()));
      p.kill();
      await Promise.race([exited, new Promise((r) => setTimeout(r, 3000))]);
    }
    if (dir) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      } catch {
        /* temp dir; best effort */
      }
    }
  }

  async function launch(): Promise<string> {
    profile = mkdtempSync(join(tmpdir(), 'orbyte-ext-'));
    proc = spawn(chrome(), [
      '--headless=new', `--user-data-dir=${profile}`, '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check',
      '--disable-extensions', '--disable-sync', '--disable-background-networking', '--disable-component-update', '--mute-audio', 'about:blank',
    ], { env: allowListEnv(process.env), stdio: 'ignore', windowsHide: true });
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

  /** Opens the URL in a fresh headless Chrome, reads title and text, and closes it again. */
  async function read(raw: string): Promise<ExternalPage> {
    const u = checkUrl(raw);
    await approve(u);
    try {
      const wsUrl = await launch();
      const ws = new WebSocket(wsUrl);
      await new Promise<void>((res, rej) => {
        ws.onopen = () => res();
        ws.onerror = () => rej(new AppError('PROVIDER_FAILED', 'Could not reach headless Chrome'));
      });
      let id = 0;
      const pending = new Map<number, (m: { result?: any; error?: { message: string } }) => void>();
      const waiters: Array<{ method: string; sid: string; done: () => void }> = [];
      ws.onmessage = (e) => {
        const m = JSON.parse(String(e.data));
        if (m.id && pending.has(m.id)) {
          pending.get(m.id)!(m);
          pending.delete(m.id);
        } else if (m.method) {
          for (const w of waiters) if (w.method === m.method && w.sid === m.sessionId) w.done();
        }
      };
      const send = (method: string, params: object = {}, sessionId?: string) =>
        new Promise<any>((res, rej) => {
          const n = ++id;
          const t = setTimeout(() => rej(new AppError('PROVIDER_FAILED', `${method} timed out`)), 20_000);
          pending.set(n, (m) => {
            clearTimeout(t);
            if (m.error) rej(new AppError('PROVIDER_FAILED', m.error.message));
            else res(m.result);
          });
          ws.send(JSON.stringify({ id: n, method, params, sessionId }));
        });
      const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      await send('Page.enable', {}, sessionId);
      const loaded = new Promise<void>((res) => {
        const t = setTimeout(res, 20_000);
        waiters.push({ method: 'Page.loadEventFired', sid: sessionId, done: () => (clearTimeout(t), res()) });
      });
      await send('Page.navigate', { url: u.href }, sessionId);
      await loaded;
      const ev = await send('Runtime.evaluate', { expression: 'JSON.stringify({url:location.href,title:document.title,text:document.body?document.body.innerText:""})', returnByValue: true }, sessionId);
      const page = JSON.parse(ev.result.value as string) as { url: string; title: string; text: string };
      ws.close();
      // A redirect to another origin needs the same approval; the text of an unapproved origin is dropped.
      const final = checkUrl(page.url);
      if (!LOOPBACK.has(final.hostname) && !allowed.has(final.origin)) {
        if (!(await deps.confirm(final.origin))) throw new AppError('PERMISSION_DENIED', `The page redirected to ${final.origin}, which was not approved`);
        allowed.add(final.origin);
      }
      const text = page.text.replace(/sk-ant-[A-Za-z0-9_-]+/g, '[redacted]');
      return { url: page.url, title: page.title.slice(0, 300), text: text.slice(0, MAX_TEXT), truncated: text.length > MAX_TEXT };
    } finally {
      await cleanup();
    }
  }

  return { read, stop: cleanup };
}
