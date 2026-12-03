// Window factory and guards (ARCHITECTURE §4). Pure option builders are unit-tested.
import type { BrowserWindowConstructorOptions, Session, WebContents } from 'electron';
import { originOf } from './ipc/router';
import { log } from './redact';

export const APP_ORIGIN = 'app://orbyte';

/**
 * Allowed renderer origins, computed once from the build mode (SECURITY P2-4).
 * Production builds allow only app://orbyte.
 */
/** The dev server is trusted only on a loopback host; anything else (a remote ELECTRON_RENDERER_URL) is ignored. */
export function loopbackOrigin(url: string | undefined): string | null {
  const o = url ? originOf(url) : null;
  if (!o) return null;
  const { protocol, hostname } = new URL(o);
  return (protocol === 'http:' || protocol === 'https:') && ['localhost', '127.0.0.1', '[::1]'].includes(hostname) ? o : null;
}

export function allowedOrigins(isDevBuild: boolean, devServerUrl: string | undefined): string[] {
  const dev = isDevBuild ? loopbackOrigin(devServerUrl) : null;
  return dev ? [APP_ORIGIN, dev] : [APP_ORIGIN];
}

/**
 * Dev-only CSP for the Vite server. 'unsafe-inline' scripts exist only for the React Refresh preamble Vite injects
 * into index.html; it is applied to responses from that one loopback origin, never to app:// or anything else.
 */
export function devCsp(devOrigin: string): string {
  const ws = devOrigin.replace(/^http/, 'ws');
  return `default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src blob:; connect-src 'self' ${devOrigin} ${ws}; object-src 'none'; base-uri 'none'`;
}

/** Window colours per theme: first-paint background and native caption-button glyphs (readable on both). */
export function windowColors(dark: boolean): { background: string; symbol: string } {
  return dark ? { background: '#0a0e15', symbol: '#b6bfce' } : { background: '#f1f4f8', symbol: '#4f545c' };
}

export function createWindowOptions(preloadPath: string, dark = true): BrowserWindowConstructorOptions {
  const c = windowColors(dark);
  return {
    width: 1280,
    height: 800,
    minWidth: 720,
    minHeight: 480,
    show: false,
    title: 'Orbyte',
    backgroundColor: c.background,
    autoHideMenuBar: true,
    // The in-app top bar is the title bar; keep only the native window buttons (transparent overlay, mid-grey glyphs
    // that read on both themes) so the title is not drawn twice.
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#00000000', symbolColor: c.symbol, height: 42 },
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      spellcheck: false,
    },
  };
}

/** Deny popups, foreign navigation, webviews and every permission request. */
export function hardenWebContents(contents: WebContents, allowed: readonly string[]): void {
  const ok = new Set(allowed);
  contents.setWindowOpenHandler(({ url }) => {
    log('warn', `Blocked window.open to ${originOf(url) ?? 'invalid url'}`);
    return { action: 'deny' };
  });
  const guard = (event: { preventDefault(): void }, url: string) => {
    const origin = originOf(url);
    if (!origin || !ok.has(origin)) {
      event.preventDefault();
      log('warn', `Blocked navigation to ${origin ?? 'invalid url'}`);
    }
  };
  contents.on('will-navigate', guard);
  contents.on('will-redirect', guard);
  contents.on('will-frame-navigate', (event) => guard(event, event.url));
  contents.on('will-attach-webview', (event) => event.preventDefault());
}

/** `micOrigins`: the only origins that may use the microphone, audio only (dictation). Everything else stays denied. */
export function hardenSession(session: Session, micOrigins: readonly string[] = []): void {
  const mic = (origin: string | null | undefined | false) => !!origin && micOrigins.includes(origin);
  session.setPermissionRequestHandler((_wc, permission, callback, details) => {
    const types = (details as { mediaTypes?: string[] }).mediaTypes ?? [];
    if (permission === 'fullscreen') return callback(String(details.requestingUrl).startsWith(APP_ORIGIN)); // the app's own UI only, never a web page
    callback(permission === 'media' && mic(details.requestingUrl && originOf(details.requestingUrl)) && types.length > 0 && types.every((t) => t === 'audio'));
  });
  session.setPermissionCheckHandler((_wc, permission, origin, details) => {
    const t = (details as { mediaType?: string }).mediaType;
    if (permission === 'fullscreen') return String((details as { requestingUrl?: string }).requestingUrl ?? origin).startsWith(APP_ORIGIN);
    return permission === 'media' && mic(origin && originOf(origin)) && t === 'audio';
  });
  session.setDevicePermissionHandler(() => false);
  session.on('will-download', (event) => event.preventDefault());
}
