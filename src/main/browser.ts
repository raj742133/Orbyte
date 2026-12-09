// Browser tab (user-directed relaxation of R29, see docs/CHANGELOG-DECISIONS.md). A normal, signed-in-capable browser for the user's
// own use: native WebContentsView tabs laid over the Browser view, in one persistent profile (so logins and cookies survive restarts).
//  - Separate from the agent: no tool, MCP server or IPC channel hands page content to a model, and nothing here reads page text.
//  - Web addresses only (http/https, no credentials); downloads, window.open to non-web URLs, and every permission except
//    clipboard-write are refused. Links and plain window.open calls open as tabs; a scripted popup window (window.open with
//    window features, e.g. "Sign in with Google") opens as a small child window linked to its opener, so window.opener and
//    postMessage work and the popup can close itself when sign-in finishes. Page content is untrusted and never reaches
//    Node: no preload, sandboxed, same profile and guards as the tab that opened it.
//  - The renderer sends intent plus the page rectangle; the main process owns the views and reports tab state back.
import { WebContentsView, session as electronSession, type BrowserWindow, type BrowserWindowConstructorOptions, type Session } from 'electron';
import { AppError } from './errors';
import { log } from './redact';
import { browserKey, browserUserAgent, isAllowedFrameUrl, isWebUrl, permissionAllowed, resolveAddress, tabLabel } from './browser-policy';
import type { WebState } from '../shared/schemas/web';

export const BROWSER_PARTITION = 'persist:orbyte-browser';
export const MAX_WEB_TABS = 12;

export interface WebBrowserDeps {
  window: () => BrowserWindow | null;
  onState: (s: WebState) => void;
  /** Native yes/no before the saved profile (logins, cookies, cache) is wiped. */
  confirmClear: () => Promise<boolean>;
}

type Tab = { id: number; view: WebContentsView; title: string; url: string; loading: boolean; error: string | null; private: boolean; profile?: string; favicon?: string; favGen?: number; popups: Set<BrowserWindow> };

/** Open popup windows per tab; a page that keeps opening more gets tabs instead. */
export const MAX_POPUPS_PER_TAB = 3;

/**
 * Size of a popup window from window.open's features string ("width=500,height=600"), clamped to a sensible range.
 * Pure. Sign-in popups usually ask for about 500x600.
 */
export function popupSize(features: string): { width: number; height: number } {
  const get = (k: string) => {
    const m = new RegExp(`(?:^|[,\\s])${k}\\s*=\\s*(\\d{2,5})`, 'i').exec(features);
    return m ? Number(m[1]) : null;
  };
  const clamp = (n: number | null, lo: number, hi: number, d: number) => (n === null ? d : Math.min(hi, Math.max(lo, n)));
  return { width: clamp(get('width'), 320, 1000, 500), height: clamp(get('height'), 360, 900, 640) };
}

/** True when window.open asked for a separate window (features given), which is how sign-in popups open. Links and plain window.open(url) are tabs. */
export const isPopupRequest = (disposition: string): boolean => disposition === 'new-window';

/** Favicons reach the renderer only as small image data URLs (its CSP allows data: images, never remote ones). */
export const MAX_FAVICON_BYTES = 48 * 1024;
const FAVICON_TYPES = /^image\/(png|x-icon|vnd\.microsoft\.icon|svg\+xml|gif|jpeg|webp)$/i;
export function faviconDataUrl(contentType: string, bytes: Uint8Array): string | null {
  const type = contentType.split(';')[0]!.trim().toLowerCase();
  if (!FAVICON_TYPES.test(type) || bytes.byteLength === 0 || bytes.byteLength > MAX_FAVICON_BYTES) return null;
  return `data:${type};base64,${Buffer.from(bytes).toString('base64')}`;
}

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
  let focusAddress = 0;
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
  const named = new Map<string, Session>();
  /** The default profile, or a named one (its own persistent logins and cookies, shared by its tabs). */
  function profile(name?: string): Session {
    if (!name) {
      sess ??= harden(electronSession.fromPartition(BROWSER_PARTITION));
      return sess;
    }
    if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(name)) throw new AppError('VALIDATION', 'Profile names use lowercase letters, digits and dashes.');
    let s = named.get(name);
    if (!s) {
      s = harden(electronSession.fromPartition(`${BROWSER_PARTITION}-${name}`));
      named.set(name, s);
    }
    return s;
  }
  /** A private tab gets its own in-memory profile: no cookies, logins or history survive it, and it shares nothing with other tabs. */
  const privateProfile = (): Session => harden(electronSession.fromPartition(`orbyte-private-${++privateN}`));

  function snapshot(): WebState {
    return {
      tabs: tabs.map((t) => {
        const h = t.view.webContents.isDestroyed() ? null : t.view.webContents.navigationHistory;
        return { id: t.id, title: tabLabel(t.title, t.url), url: t.url, loading: t.loading, canGoBack: !!h?.canGoBack(), canGoForward: !!h?.canGoForward(), error: t.error, private: t.private, ...(t.profile ? { profile: t.profile } : {}), ...(t.favicon ? { favicon: t.favicon } : {}) };
      }),
      activeTab: active,
      notice,
      ...(focusAddress ? { focusAddress } : {}),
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

  function addTab(url: string, activate = true, isPrivate = false, profileName?: string): Tab {
    const win = deps.window();
    if (!win || win.isDestroyed()) throw new AppError('NOT_FOUND', 'The window is not available.');
    if (tabs.length >= MAX_WEB_TABS) throw new AppError('VALIDATION', `At most ${MAX_WEB_TABS} browser tabs can be open.`);
    let view!: WebContentsView;
    creating = true; // tells the app-wide 'web-contents-created' hardening (app origin only) to leave this one alone
    try {
      view = new WebContentsView({
        webPreferences: { session: isPrivate ? privateProfile() : profile(profileName), sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false, webviewTag: false, spellcheck: false },
      });
    } finally {
      creating = false;
    }
    const tab: Tab = { id: nextId++, view, title: '', url, loading: true, error: null, private: isPrivate, popups: new Set(), ...(profileName && !isPrivate ? { profile: profileName } : {}) };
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
    // Browser shortcuts while the page has focus (the page would get them otherwise).
    wc.on('before-input-event', (event, input) => {
      const a = browserKey(input);
      if (!a) return;
      event.preventDefault();
      try {
        const i = tabs.findIndex((t) => t.id === tab.id);
        if (a === 'new') addTab('about:blank', true, tab.private, tab.profile);
        else if (a === 'private') addTab('about:blank', true, true);
        else if (a === 'close') closeTab(tab.id);
        else if (a === 'reload') wc.reload();
        else if (a === 'back' && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
        else if (a === 'forward' && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
        else if ((a === 'next' || a === 'prev') && tabs.length > 1) active = tabs[(i + (a === 'next' ? 1 : -1) + tabs.length) % tabs.length]!.id;
        else if (a === 'address') {
          focusAddress++;
          deps.window()?.webContents.focus();
        }
      } catch (e) {
        say(e instanceof Error ? e.message : 'That did not work.');
        return;
      }
      layout();
      emit();
    });
    wc.setUserAgent(browserUserAgent(process.versions.chrome));
    wc.setWindowOpenHandler(({ url, disposition, features }) => {
      if (!isWebUrl(url)) {
        say('A page tried to open something that is not a web address; it was blocked.');
        return { action: 'deny' };
      }
      const win = deps.window();
      if (isPopupRequest(disposition) && tab.popups.size < MAX_POPUPS_PER_TAB && win && !win.isDestroyed()) {
        // A real child window, so the opener link (window.opener, postMessage, window.close) works. Chromium creates it in
        // the opener's profile; did-create-window below adds the same guards a tab has.
        popupPending = Date.now();
        const { width, height } = popupSize(features);
        const options: BrowserWindowConstructorOptions = {
          parent: win,
          width,
          height,
          minimizable: false,
          autoHideMenuBar: true,
          backgroundColor: '#ffffff',
          webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false, webviewTag: false, spellcheck: false },
        };
        return { action: 'allow', outlivesOpener: false, overrideBrowserWindowOptions: options };
      }
      try {
        addTab(url, true, tab.private, tab.profile);
      } catch (e) {
        say(e instanceof Error ? e.message : 'Could not open the link.');
      }
      return { action: 'deny' };
    });
    wc.on('did-create-window', (child) => {
      popupPending = 0;
      wirePopup(tab, child);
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
      const origin = (u: string) => {
        try {
          return new URL(u).origin;
        } catch {
          return '';
        }
      };
      if (origin(url) !== origin(tab.url)) tab.favicon = undefined; // another site: its icon arrives with page-favicon-updated
      tab.url = url;
      emit();
    };
    // The tab strip shows each tab's icon. Fetched in the tab's own profile without cookies (the ad blocker still applies),
    // capped in size and type, and handed over as a data URL; any failure leaves the generic globe.
    wc.on('page-favicon-updated', (_e, urls) => {
      const gen = (tab.favGen = (tab.favGen ?? 0) + 1);
      const url = urls.find((u) => isWebUrl(u));
      if (!url) return;
      void (async () => {
        try {
          const r = await wc.session.fetch(url, { credentials: 'omit' });
          const len = Number(r.headers.get('content-length') ?? '0');
          if (!r.ok || len > MAX_FAVICON_BYTES) return;
          const data = faviconDataUrl(r.headers.get('content-type') ?? '', new Uint8Array(await r.arrayBuffer()));
          if (!data || gen !== tab.favGen || wc.isDestroyed()) return;
          tab.favicon = data;
          emit();
        } catch {
          /* no icon: the strip shows the globe */
        }
      })();
    });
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

  /** A sign-in popup window: same untrusted-page rules as a tab. It closes itself (window.close) or goes with its tab. */
  function wirePopup(tab: Tab, child: BrowserWindow): void {
    tab.popups.add(child);
    child.setMenu(null);
    child.on('closed', () => tab.popups.delete(child));
    const pc = child.webContents;
    pc.setUserAgent(browserUserAgent(process.versions.chrome));
    // A popup's own window.open: web addresses become tabs, never more windows.
    pc.setWindowOpenHandler(({ url }) => {
      if (isWebUrl(url)) {
        try {
          addTab(url, true, tab.private, tab.profile);
          layout();
          emit();
        } catch (e) {
          say(e instanceof Error ? e.message : 'Could not open the link.');
        }
      } else say('A page tried to open something that is not a web address; it was blocked.');
      return { action: 'deny' };
    });
    const guard = (event: { preventDefault(): void }, url: string, isMainFrame: boolean) => {
      if (isMainFrame ? isWebUrl(url) : isAllowedFrameUrl(url)) return;
      event.preventDefault();
      log('warn', 'Browser popup blocked a non-web navigation');
    };
    pc.on('will-frame-navigate', (event) => guard(event, event.url, event.isMainFrame));
    pc.on('will-redirect', (event) => guard(event, event.url, event.isMainFrame));
    pc.on('will-attach-webview', (event) => event.preventDefault());
  }
  const closePopups = (tab: Tab) => {
    for (const w of [...tab.popups]) if (!w.isDestroyed()) w.close();
    tab.popups.clear();
  };
  let popupPending = 0;

  const find = (id: number | undefined): Tab | undefined => tabs.find((t) => t.id === (id ?? active));
  const current = () => find(undefined);

  function closeTab(id: number): void {
    const i = tabs.findIndex((t) => t.id === id);
    if (i < 0) return;
    const [tab] = tabs.splice(i, 1);
    closePopups(tab!);
    const win = deps.window();
    if (win && !win.isDestroyed()) win.contentView.removeChildView(tab!.view);
    if (!tab!.view.webContents.isDestroyed()) tab!.view.webContents.close();
    if (active === id) active = (tabs[i] ?? tabs[i - 1])?.id ?? null;
  }

  return {
    /** True while a tab's web contents is being built; the app-wide window hardening skips it (it would block every web origin). */
    get creating() {
      // Also while a popup window that a tab's page asked for is being built (cleared by did-create-window, or after 5 s).
      return creating || (popupPending > 0 && Date.now() - popupPending < 5000);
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
    tab(action: 'new' | 'private' | 'select' | 'close', id?: number, profileName?: string): WebState {
      notice = null;
      if (action === 'new') addTab('about:blank', true, false, profileName);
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
    /** Wipes a saved profile (logins, cookies, cache) after a native confirmation, and closes that profile's tabs. */
    async clear(profileName?: string): Promise<WebState> {
      if (!(await deps.confirmClear())) return snapshot();
      for (const t of [...tabs]) if (!t.private && t.profile === profileName) closeTab(t.id);
      const s = profile(profileName);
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
