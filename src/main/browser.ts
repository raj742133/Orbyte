// Browser tab (user-directed relaxation of R29, see docs/CHANGELOG-DECISIONS.md). A normal, signed-in-capable browser for the user's
// own use: native WebContentsView tabs laid over the Browser view, in one persistent profile (so logins and cookies survive restarts).
//  - Separate from the agent: no tool, MCP server or IPC channel hands page content to a model, and nothing here reads page text.
//  - Web addresses only (http/https, no credentials); downloads, window.open to non-web URLs, and every permission except
//    clipboard-write are refused. Popups open as tabs. Page content is untrusted and never reaches Node: no preload, sandboxed.
//  - The renderer sends intent plus the page rectangle; the main process owns the views and reports tab state back.
import { WebContentsView, session as electronSession, type BrowserWindow, type Session } from 'electron';
import { AppError } from './errors';
import { log } from './redact';
import { browserUserAgent, isAllowedFrameUrl, isWebUrl, permissionAllowed, resolveAddress, tabLabel } from './browser-policy';
import type { WebState } from '../shared/schemas/web';

export const BROWSER_PARTITION = 'persist:orbyte-browser';
export const MAX_WEB_TABS = 12;

export interface WebBrowserDeps {
  window: () => BrowserWindow | null;
  onState: (s: WebState) => void;
  /** Native yes/no before the saved profile (logins, cookies, cache) is wiped. */
  confirmClear: () => Promise<boolean>;
}

type Tab = { id: number; view: WebContentsView; title: string; url: string; loading: boolean; error: string | null; private: boolean };

/** Small built-in ad/tracker block list (host suffixes). Requests to these hosts are cancelled in every browser profile. */
export const AD_HOSTS = ['doubleclick.net', 'googlesyndication.com', 'googleadservices.com', 'adservice.google.com', 'google-analytics.com', 'googletagservices.com', 'adnxs.com', 'criteo.com', 'taboola.com', 'outbrain.com', 'amazon-adsystem.com', 'scorecardresearch.com', 'moatads.com', 'pubmatic.com', 'rubiconproject.com', 'adsrvr.org', 'quantserve.com', 'zedo.com', 'hotjar.com', 'facebook.net'];
export function isAdHost(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  return AD_HOSTS.some((d) => h === d || h.endsWith(`.${d}`));
}
type Bounds = { x: number; y: number; width: number; height: number; visible: boolean };

export function createWebBrowser(deps: WebBrowserDeps) {
  const tabs: Tab[] = [];
  let active: number | null = null;
  let nextId = 1;
  let notice: string | null = null;
  let bounds: Bounds | null = null;
  let sess: Session | null = null;
  let creating = false;
  let disposed = false;

  let privateN = 0;
  function harden(s: Session): Session {
    s.setUserAgent(browserUserAgent(process.versions.chrome));
    s.setPermissionRequestHandler((_wc, permission, callback) => callback(permissionAllowed(permission)));
    s.setPermissionCheckHandler((_wc, permission) => permissionAllowed(permission));
    s.setDevicePermissionHandler(() => false);
    s.on('will-download', (event, item) => {
      event.preventDefault();
      say(`Downloads are blocked in the Orbyte browser (${item.getFilename()}).`);
    });
    s.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (d, cb) => {
      let block = false;
      try {
        block = isAdHost(new URL(d.url).hostname);
      } catch {
        /* not a URL: let the normal guards decide */
      }
      cb({ cancel: block });
    });
    return s;
  }
  function profile(): Session {
    sess ??= harden(electronSession.fromPartition(BROWSER_PARTITION));
    return sess;
  }
  /** A private tab gets its own in-memory profile: no cookies, logins or history survive it, and it shares nothing with other tabs. */
  const privateProfile = (): Session => harden(electronSession.fromPartition(`orbyte-private-${++privateN}`));

  function snapshot(): WebState {
    return {
      tabs: tabs.map((t) => {
        const h = t.view.webContents.isDestroyed() ? null : t.view.webContents.navigationHistory;
        return { id: t.id, title: tabLabel(t.title, t.url), url: t.url, loading: t.loading, canGoBack: !!h?.canGoBack(), canGoForward: !!h?.canGoForward(), error: t.error, private: t.private };
      }),
      activeTab: active,
      notice,
    };
  }
  const emit = () => {
    if (!disposed) deps.onState(snapshot());
  };
  function say(text: string | null): void {
    notice = text;
    emit();
  }

  /** Puts the active tab at the rectangle the renderer reported (CSS px -> window DIPs, which differ when the UI is zoomed). */
  function layout(): void {
    const win = deps.window();
    const zoom = win && !win.isDestroyed() ? win.webContents.getZoomFactor() : 1;
    for (const t of tabs) {
      const show = t.id === active && !!bounds && bounds.visible && bounds.width > 1 && bounds.height > 1;
      if (show && bounds) {
        t.view.setBounds({ x: Math.round(bounds.x * zoom), y: Math.round(bounds.y * zoom), width: Math.round(bounds.width * zoom), height: Math.round(bounds.height * zoom) });
      }
      t.view.setVisible(show);
    }
  }

  function addTab(url: string, activate = true, isPrivate = false): Tab {
    const win = deps.window();
    if (!win || win.isDestroyed()) throw new AppError('NOT_FOUND', 'The window is not available.');
    if (tabs.length >= MAX_WEB_TABS) throw new AppError('VALIDATION', `At most ${MAX_WEB_TABS} browser tabs can be open.`);
    let view!: WebContentsView;
    creating = true; // tells the app-wide 'web-contents-created' hardening (app origin only) to leave this one alone
    try {
      view = new WebContentsView({
        webPreferences: { session: isPrivate ? privateProfile() : profile(), sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false, webviewTag: false, spellcheck: false },
      });
    } finally {
      creating = false;
    }
    const tab: Tab = { id: nextId++, view, title: '', url, loading: true, error: null, private: isPrivate };
    view.setVisible(false);
    win.contentView.addChildView(view);
    tabs.push(tab);
    wire(tab);
    if (activate) active = tab.id;
    layout();
    void view.webContents.loadURL(url).catch(() => undefined); // failures arrive as did-fail-load
    emit();
    return tab;
  }

  function wire(tab: Tab): void {
    const wc = tab.view.webContents;
    wc.setUserAgent(browserUserAgent(process.versions.chrome));
    wc.setWindowOpenHandler(({ url }) => {
      if (isWebUrl(url)) {
        try {
          addTab(url, true, tab.private);
        } catch (e) {
          say(e instanceof Error ? e.message : 'Could not open the link.');
        }
      } else say('A page tried to open something that is not a web address; it was blocked.');
      return { action: 'deny' };
    });
    const guard = (event: { preventDefault(): void }, url: string, isMainFrame: boolean) => {
      if (isMainFrame ? isWebUrl(url) : isAllowedFrameUrl(url)) return;
      event.preventDefault();
      log('warn', 'Browser tab blocked a non-web navigation');
      say('Only http and https pages can be opened here; that link was blocked.');
    };
    wc.on('will-frame-navigate', (event) => guard(event, event.url, event.isMainFrame));
    wc.on('will-redirect', (event) => guard(event, event.url, event.isMainFrame));
    wc.on('will-attach-webview', (event) => event.preventDefault());
    wc.on('page-title-updated', (_e, title) => {
      tab.title = title;
      emit();
    });
    wc.on('did-start-loading', () => {
      tab.loading = true;
      tab.error = null;
      emit();
    });
    wc.on('did-stop-loading', () => {
      tab.loading = false;
      tab.url = wc.getURL() || tab.url;
      emit();
    });
    const moved = (_e: unknown, url: string) => {
      tab.url = url;
      emit();
    };
    wc.on('did-navigate', moved);
    wc.on('did-navigate-in-page', moved);
    wc.on('did-fail-load', (_e, code, description, url, isMainFrame) => {
      if (!isMainFrame || code === -3) return; // -3: the load was replaced or cancelled
      tab.loading = false;
      tab.error = `${description || 'The page could not be loaded'} (${url})`.slice(0, 300);
      emit();
    });
    wc.on('render-process-gone', (_e, d) => {
      tab.loading = false;
      tab.error = `The page crashed (${d.reason}). Reload to try again.`;
      emit();
    });
  }

  const find = (id: number | undefined): Tab | undefined => tabs.find((t) => t.id === (id ?? active));
  const current = () => find(undefined);

  function closeTab(id: number): void {
    const i = tabs.findIndex((t) => t.id === id);
    if (i < 0) return;
    const [tab] = tabs.splice(i, 1);
    const win = deps.window();
    if (win && !win.isDestroyed()) win.contentView.removeChildView(tab!.view);
    if (!tab!.view.webContents.isDestroyed()) tab!.view.webContents.close();
    if (active === id) active = (tabs[i] ?? tabs[i - 1])?.id ?? null;
  }

  return {
    /** True while a tab's web contents is being built; the app-wide window hardening skips it (it would block every web origin). */
    get creating() {
      return creating;
    },
    state: (): WebState => snapshot(),
    /** Address-bar text -> navigate the active tab (or open the first tab). */
    go(input: string): WebState {
      const r = resolveAddress(input);
      notice = null;
      if (!r.ok) {
        notice = r.reason;
        return snapshot();
      }
      const t = current();
      if (t) {
        t.url = r.url;
        t.error = null;
        void t.view.webContents.loadURL(r.url).catch(() => undefined);
        emit();
      } else addTab(r.url);
      return snapshot();
    },
    tab(action: 'new' | 'private' | 'select' | 'close', id?: number): WebState {
      notice = null;
      if (action === 'new') addTab('about:blank');
      else if (action === 'private') addTab('about:blank', true, true);
      else if (action === 'select') {
        if (find(id)) active = id ?? active;
      } else if (id !== undefined) closeTab(id);
      layout();
      emit();
      return snapshot();
    },
    nav(action: 'back' | 'forward' | 'reload' | 'stop'): WebState {
      notice = null;
      const wc = current()?.view.webContents;
      if (wc && !wc.isDestroyed()) {
        if (action === 'back' && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
        else if (action === 'forward' && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
        else if (action === 'reload') wc.reload();
        else if (action === 'stop') wc.stop();
      }
      emit();
      return snapshot();
    },
    setBounds(b: Bounds): void {
      bounds = b;
      layout();
    },
    /** Wipes the saved profile (logins, cookies, cache) after a native confirmation, and closes every tab. */
    async clear(): Promise<WebState> {
      if (!(await deps.confirmClear())) return snapshot();
      for (const t of [...tabs]) closeTab(t.id);
      const s = profile();
      await s.clearStorageData();
      await s.clearCache();
      await s.clearAuthCache();
      say('Browsing data cleared.');
      return snapshot();
    },
    dispose(): void {
      disposed = true;
      for (const t of [...tabs]) closeTab(t.id);
    },
  };
}

export type WebBrowser = ReturnType<typeof createWebBrowser>;
