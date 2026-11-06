// Window factory and guards (ARCHITECTURE §4). Pure option builders are unit-tested.
import type { BrowserWindowConstructorOptions, Session, WebContents } from 'electron';
import { originOf } from './ipc/router';
import { log } from './redact';

export const APP_ORIGIN = 'app://orbyte';

/**
 * Allowed renderer origins, computed once from the build mode (SECURITY P2-4).
 * Production builds allow only app://orbyte.
 */
export function allowedOrigins(isDevBuild: boolean, devServerUrl: string | undefined): string[] {
  const dev = isDevBuild && devServerUrl ? originOf(devServerUrl) : null;
  return dev ? [APP_ORIGIN, dev] : [APP_ORIGIN];
}

export function createWindowOptions(preloadPath: string): BrowserWindowConstructorOptions {
  return {
    width: 1280,
    height: 800,
    minWidth: 720,
    minHeight: 480,
    show: false,
    title: 'Orbyte',
    backgroundColor: '#16171a',
    autoHideMenuBar: true,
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

export function hardenSession(session: Session): void {
  session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  session.setPermissionCheckHandler(() => false);
  session.setDevicePermissionHandler(() => false);
  session.on('will-download', (event) => event.preventDefault());
}
