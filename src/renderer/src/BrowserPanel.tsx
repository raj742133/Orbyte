// Browser tab: a normal browser for the user's own use (sign in, play music, shop). The pages are native views owned by the main
// process and laid over the placeholder below; this component only sends intent (address, tab and nav actions) and the on-screen
// rectangle of the placeholder. A native view always paints above the page's DOM, so the view is hidden whenever a menu, dialog or
// the start page needs the space, and whenever this panel is not the one on screen.
import { useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import { useApi, useIsActive, useProjectId } from './project-api';
import { localServers, shortUrl, subscribeLocalServers } from './local-servers';
import { Icon } from './icons';
import type { WebState } from '../../shared/schemas/web';
import { LiveChromeView } from './LiveChromeView';
import { LivePreviewPanel } from './LivePreviewPanel';
import { POINTER_BOX_ATTR, pointerCovers } from './point-registry';

const EMPTY: WebState = { tabs: [], activeTab: null, notice: null };
// [data-resizing]: while a layout divider is dragged the native view would swallow the pointer events, so it steps aside.
const OVERLAYS = '[role="dialog"], [role="alertdialog"], [role="menu"], .finder, .confirm, .ctx-menu, [data-resizing]';
const START_LINKS = [
  { label: 'Google', input: 'https://www.google.com/' },
  { label: 'YouTube', input: 'https://www.youtube.com/' },
  { label: 'YouTube Music', input: 'https://music.youtube.com/' },
  { label: 'Amazon', input: 'https://www.amazon.com/' },
  { label: 'Wikipedia', input: 'https://www.wikipedia.org/' },
];

// Bookmarks are a per-computer convenience kept in localStorage (title + http(s) URL only).
type Bookmark = { title: string; url: string };
const BM_KEY = 'orbyte:bookmarks';
const loadBookmarks = (): Bookmark[] => {
  try {
    const v = JSON.parse(localStorage.getItem(BM_KEY) ?? '[]') as unknown;
    return Array.isArray(v) ? (v as Bookmark[]).filter((b) => b && typeof b.url === 'string' && /^https?:\/\//i.test(b.url)).slice(0, 60) : [];
  } catch {
    return [];
  }
};

// One native view exists for the whole window, but every open project has a panel. Only the panel that is on screen reports bounds.
let owner: symbol | null = null;

export function BrowserPanel() {
  const api = useApi();
  const projectActive = useIsActive();
  const projectId = useProjectId();
  const servers = useSyncExternalStore(subscribeLocalServers, () => localServers(projectId));
  const [st, setSt] = useState<WebState>(EMPTY);
  const [addr, setAddr] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [marks, setMarks] = useState<Bookmark[]>(loadBookmarks);
  const saveMarks = (next: Bookmark[]) => {
    setMarks(next);
    try { localStorage.setItem(BM_KEY, JSON.stringify(next)); } catch { /* storage can be blocked */ }
  };
  const box = useRef<HTMLDivElement>(null);
  const editing = useRef(false);
  // The ⋯ menu (profile for new tabs, private tab, clear data). role=menu, so the page view steps aside while it is open.
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!menuOpen) return;
    const down = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    window.addEventListener('mousedown', down);
    return () => window.removeEventListener('mousedown', down);
  }, [menuOpen]);
  // Profiles: each has its own logins and cookies. New tabs open in the chosen one; Clear data clears the shown tab's.
  const [profiles, setProfiles] = useState<string[]>(() => {
    try {
      const v = JSON.parse(localStorage.getItem('orbyte:browser-profiles') ?? '[]') as unknown;
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(x)).slice(0, 12) : [];
    } catch {
      return [];
    }
  });
  const [prof, setProf] = useState('');
  const [naming, setNaming] = useState<string | null>(null);
  const addProfile = (raw: string) => {
    const name = raw.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+/, '').slice(0, 32);
    setNaming(null);
    if (!name) return;
    const next = profiles.includes(name) ? profiles : [...profiles, name].slice(0, 12);
    setProfiles(next);
    try { localStorage.setItem('orbyte:browser-profiles', JSON.stringify(next)); } catch { /* storage can be blocked */ }
    setProf(name);
  };
  const addrInput = useRef<HTMLInputElement>(null);
  const me = useRef(Symbol('browser-panel'));
  // "Live Chrome" mode: a real headless Chrome the assistant tools can drive, plus local dev-server attach. Chrome is only
  // started from that mode and is closed when the mode is left (LiveChromeView stops it when it unmounts).
  const [mode, setMode] = useState<'web' | 'chrome'>('web');
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const startOpen = useRef(true);
  const activeRef = useRef(projectActive);
  activeRef.current = projectActive;
  const report = useRef<() => void>(() => undefined);

  const tab = st.tabs.find((t) => t.id === st.activeTab) ?? null;
  const onStart = !tab || tab.url === 'about:blank';
  startOpen.current = onStart;
  const shownUrl = tab && tab.url !== 'about:blank' ? tab.url : '';

  useEffect(() => {
    if (!editing.current) setAddr(shownUrl);
  }, [shownUrl]);

  useEffect(() => {
    const off = window.orbyte.events?.on('web:state-changed', (s: WebState) => setSt(s));
    void api.web.state({}).then((r) => r.ok && setSt(r.data));
    return () => off?.();
  }, []);

  // Keep the native view on the placeholder, and hide it whenever something else needs the space.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const id = me.current;
    let raf = 0;
    let last = '';
    let shown = false;
    let mo: MutationObserver | null = null;
    const send = () => {
      raf = 0;
      const r = el.getBoundingClientRect();
      const onScreen = activeRef.current && r.width > 1 && r.height > 1 && el.offsetParent !== null;
      // The on-screen pointer (ring, arrow, label) is DOM too: while it draws over the page the view steps aside, and it comes
      // back when the ~3 s ring is removed (the layer leaving the DOM is a childList change the observer below sees).
      const area = { left: r.left, top: r.top, width: r.width, height: r.height };
      const visible = onScreen && modeRef.current === 'web' && !startOpen.current && !document.querySelector(OVERLAYS) && !pointerCovers(area);
      if (!visible && owner !== id) return;
      if (onScreen) owner = id;
      const b = { x: Math.max(0, Math.round(r.left)), y: Math.max(0, Math.round(r.top)), width: Math.max(0, Math.round(r.width)), height: Math.max(0, Math.round(r.height)), visible };
      const key = JSON.stringify(b);
      if (key === last) return;
      last = key;
      void api.web.bounds(b);
    };
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(send);
    };
    report.current = schedule;
    const watch = (on: boolean) => {
      if (on === shown) return;
      shown = on;
      if (on) {
        mo = new MutationObserver(schedule); // menus and dialogs open and close anywhere in the document
        mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-resizing', POINTER_BOX_ATTR] });
      } else {
        mo?.disconnect();
        mo = null;
      }
    };
    const ro = new ResizeObserver(() => {
      watch(el.offsetParent !== null && el.getBoundingClientRect().width > 1);
      schedule();
    });
    ro.observe(el);
    window.addEventListener('resize', schedule);
    schedule();
    return () => {
      ro.disconnect();
      mo?.disconnect();
      window.removeEventListener('resize', schedule);
      if (raf) cancelAnimationFrame(raf);
      if (owner === id) {
        owner = null;
        void api.web.bounds({ x: 0, y: 0, width: 0, height: 0, visible: false });
      }
    };
  }, []);
  useEffect(() => report.current(), [projectActive, onStart, st.activeTab, mode]);
  // Ctrl+L pressed inside a page: focus the address bar here.
  useEffect(() => {
    if (st.focusAddress && projectActive) addrInput.current?.select();
  }, [st.focusAddress, projectActive]);
  // Browser keys while the Browser panel (not the page) has focus.
  const onPanelKey = (e: KeyboardEvent<HTMLElement>) => {
    const mod = navigator.platform.toLowerCase().includes('mac') ? e.metaKey : e.ctrlKey;
    const k = e.key.toLowerCase();
    if (mod && !e.shiftKey && k === 't') void run(api.web.tab({ action: 'new', ...(prof ? { profile: prof } : {}) }));
    else if (mod && !e.shiftKey && k === 'l') addrInput.current?.select();
    else if (mod && !e.shiftKey && k === 'w' && tab) void run(api.web.tab({ action: 'close', id: tab.id }));
    else if ((mod && !e.shiftKey && k === 'r') || e.key === 'F5') void run(api.web.nav({ action: 'reload' }));
    else return;
    e.preventDefault();
    e.stopPropagation();
  };

  const run = async (p: Promise<{ ok: true; data: WebState } | { ok: false; message: string }>) => {
    setError(null);
    const r = await p;
    if (r.ok) setSt(r.data);
    else setError(r.message);
  };
  const go = (input: string) => {
    editing.current = false;
    if (input.trim()) void run(api.web.go({ input: input.trim() }));
  };
  const message = error ?? st.notice ?? tab?.error ?? null;
  const marked = !!shownUrl && marks.some((b) => b.url === shownUrl);
  const toggleMark = () => {
    if (!shownUrl || !tab) return;
    saveMarks(marked ? marks.filter((b) => b.url !== shownUrl) : [{ title: (tab.title || shownUrl).slice(0, 120), url: shownUrl }, ...marks].slice(0, 60));
  };

  // Web / Live Chrome: a small icon toggle at the end of the address row (and of the Live Chrome header).
  const modeToggle = (
    <div className="browser-mode browser-mode-icons" role="group" aria-label="Browser mode">
      <button type="button" className="browser-mode-btn" aria-pressed={mode === 'web'} aria-label="Web" title="Web: your own browsing, sign-ins kept per profile" onClick={() => setMode('web')}>
        <Icon name="globe" />
      </button>
      <button type="button" className="browser-mode-btn" aria-pressed={mode === 'chrome'} aria-label="Live Chrome" title="Live Chrome: a real, throw-away Chrome for testing local apps (forwarded mouse and keys, signed out)" onClick={() => setMode('chrome')}>
        <Icon name="cpu" />
      </button>
    </div>
  );
  const newTab = () => void run(api.web.tab({ action: 'new', ...(prof ? { profile: prof } : {}) }));

  return (
    <section className="browser-panel" aria-label="Browser" data-mode={mode} onKeyDown={onPanelKey}>
      {mode === 'chrome' ? (
        <div className="browser-chrome">
          <div className="browser-bar browser-bar-chrome">
            <p className="small muted browser-mode-note">A separate, throw-away Chrome for testing local apps. Your browsing and sign-ins stay in Web.</p>
            {modeToggle}
          </div>
          <LiveChromeView />
          <LivePreviewPanel />
        </div>
      ) : null}
      <div className="browser-main" hidden={mode === 'chrome'}>
      <form className="browser-bar" aria-label="Browser address" onSubmit={(e) => { e.preventDefault(); go(addr); }}>
        <button type="button" className="icon-btn ghost" aria-label="Browser back" title="Back" disabled={!tab?.canGoBack} onClick={() => void run(api.web.nav({ action: 'back' }))}>
          <Icon name="chevronLeft" />
        </button>
        <button type="button" className="icon-btn ghost" aria-label="Browser forward" title="Forward" disabled={!tab?.canGoForward} onClick={() => void run(api.web.nav({ action: 'forward' }))}>
          <Icon name="chevronRight" />
        </button>
        <button type="button" className="icon-btn ghost" aria-label={tab?.loading ? 'Stop loading' : 'Reload page'} title={tab?.loading ? 'Stop' : 'Reload'} disabled={!tab} onClick={() => void run(api.web.nav({ action: tab?.loading ? 'stop' : 'reload' }))}>
          <Icon name={tab?.loading ? 'x' : 'refresh'} />
        </button>
        <span className="browser-address">
          {tab?.private ? <span className="browser-address-badge" title="Private tab: nothing is kept after it closes"><Icon name="lock" /></span> : tab?.profile ? <span className="browser-address-badge small" title={`Profile: ${tab.profile}`}>{tab.profile}</span> : null}
          <input
            ref={addrInput}
            className="preview-address-input"
            aria-label="Browser address or search"
            spellCheck={false}
            value={addr}
            placeholder="Search or type a web address"
            onFocus={(e) => { editing.current = true; e.currentTarget.select(); }}
            onBlur={() => { editing.current = false; }}
            onChange={(e) => setAddr(e.target.value)}
          />
          <button type="button" className="icon-btn ghost browser-star" aria-label={marked ? 'Remove bookmark' : 'Bookmark this page'} aria-pressed={marked} title={marked ? 'Remove bookmark' : 'Bookmark'} disabled={!shownUrl} onClick={toggleMark}>
            <Icon name="star" />
          </button>
        </span>
        {modeToggle}
        <span className="browser-menu-wrap" ref={menuRef}>
          <button type="button" className="icon-btn ghost" aria-label="Browser menu" title="Profile, private tab and browsing data" aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setMenuOpen((o) => !o)}>
            <Icon name="more" />
          </button>
          {menuOpen ? (
            <div className="browser-menu" role="menu" aria-label="Browser menu" onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); setMenuOpen(false); } }}>
              <span className="browser-menu-label small muted">New tabs open in</span>
              <div className="browser-profile">
                {naming !== null ? (
                  <input
                    aria-label="New profile name"
                    placeholder="work, personal…"
                    value={naming}
                    maxLength={32}
                    autoFocus
                    onChange={(e) => setNaming(e.target.value)}
                    onBlur={() => addProfile(naming)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') { e.preventDefault(); addProfile(naming); }
                      if (e.key === 'Escape') setNaming(null);
                    }}
                  />
                ) : (
                  <select aria-label="Profile for new tabs" title="New tabs open in this profile; each profile keeps its own sign-ins" value={prof} onChange={(e) => (e.target.value === '+' ? setNaming('') : setProf(e.target.value))}>
                    <option value="">Default profile</option>
                    {profiles.map((p) => (
                      <option key={p} value={p}>{p}</option>
                    ))}
                    <option value="+">New profile…</option>
                  </select>
                )}
              </div>
              <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); newTab(); }}>
                <Icon name="plus" /> New tab
              </button>
              <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); void run(api.web.tab({ action: 'private' })); }}>
                <Icon name="lock" /> New private tab
              </button>
              <button type="button" role="menuitem" className="danger" title="Sign out of every site and delete cookies and cache" onClick={() => { setMenuOpen(false); void run(api.web.clear(tab?.profile ? { profile: tab.profile } : {})); }}>
                <Icon name="trash" /> Clear data{tab?.profile ? ` (${tab.profile})` : ''}
              </button>
            </div>
          ) : null}
        </span>
      </form>
      {message ? <div className="browser-notice small" role="status">{message}</div> : null}
      <div className="browser-stage" ref={box}>
        {onStart ? (
          <div className="browser-start">
            <Icon name="globe" />
            <h3>Browser</h3>
            <p className="small muted">A normal browser for your own use. The assistant cannot see these pages.</p>
            <details className="browser-facts small muted">
              <summary>What is kept and what is blocked</summary>
              <ul>
                <li>Sign-ins stay on this computer, separately for each profile (⋯ menu). Private tabs keep nothing.</li>
                <li>Ads and trackers from common ad networks are blocked.</li>
                <li>Downloads, camera, microphone and location are blocked, and protected video (DRM) is not supported.</li>
              </ul>
            </details>
            {servers.length ? (
              <div className="browser-local" role="group" aria-label="Running in your terminal">
                <h4 className="browser-marks-h">Running in your terminal</h4>
                <div className="browser-links">
                  {servers.map((u) => (
                    <button key={u} type="button" className="browser-local-btn" title={u} onClick={() => go(u)}>
                      <span className="browser-local-dot" aria-hidden="true" />
                      {shortUrl(u)}
                      <Icon name="chevronRight" />
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
            {marks.length ? (
              <>
                <h4 className="browser-marks-h">Bookmarks</h4>
                <div className="browser-links browser-marks">
                  {marks.map((b) => (
                    <span key={b.url} className="browser-mark">
                      <button type="button" className="ghost" title={b.url} onClick={() => go(b.url)}>{b.title}</button>
                      <button type="button" className="icon-btn ghost" aria-label={`Remove bookmark ${b.title}`} onClick={() => saveMarks(marks.filter((x) => x.url !== b.url))}><Icon name="x" /></button>
                    </span>
                  ))}
                </div>
              </>
            ) : null}
            <div className="browser-links">
              {START_LINKS.map((l) => (
                <button key={l.label} type="button" className="ghost" onClick={() => go(l.input)}>{l.label}</button>
              ))}
            </div>
          </div>
        ) : null}
      </div>
      </div>
      {/* Slim icon-only tab strip on the right: favicon (globe when there is none), lock badge for private tabs, close on
          hover. The title and address are the tooltip (a native one: a DOM tooltip would sit under the page view). */}
      {mode === 'web' ? (
        <nav className="browser-strip" aria-label="Browser tabs">
          <div className="browser-strip-tabs" role="tablist" aria-label="Open tabs" aria-orientation="vertical">
            {st.tabs.map((t) => {
              const label = t.url === 'about:blank' ? 'New tab' : t.title || t.url;
              const where = t.url === 'about:blank' ? '' : t.url;
              return (
                <span key={t.id} className="browser-strip-tab" data-active={t.id === st.activeTab} data-private={t.private ? '' : undefined} data-loading={t.loading || undefined}>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={t.id === st.activeTab}
                    aria-label={label}
                    className="browser-strip-main"
                    title={`${t.private ? 'Private · ' : t.profile ? `${t.profile} · ` : ''}${label}${where && where !== label ? `\n${where}` : ''}`}
                    onClick={() => { editing.current = false; void run(api.web.tab({ action: 'select', id: t.id })); }}
                  >
                    {t.favicon ? <img className="browser-strip-fav" src={t.favicon} alt="" draggable={false} /> : <Icon name="globe" />}
                    {t.private ? (
                      <span className="browser-strip-badge" aria-hidden="true">
                        <Icon name="lock" />
                      </span>
                    ) : null}
                  </button>
                  <button type="button" className="browser-strip-close" aria-label={`Close tab ${label}`} title="Close tab" onClick={() => void run(api.web.tab({ action: 'close', id: t.id }))}>
                    <Icon name="x" />
                  </button>
                </span>
              );
            })}
          </div>
          <button type="button" className="browser-strip-add" aria-label="New browser tab" title={`New tab (Ctrl+T)${prof ? ` in ${prof}` : ''}`} onClick={newTab}>
            <Icon name="plus" />
          </button>
          <button type="button" className="browser-strip-add" aria-label="New private tab" title="New private tab: nothing is kept after it closes" onClick={() => void run(api.web.tab({ action: 'private' }))}>
            <Icon name="lock" />
          </button>
        </nav>
      ) : null}
    </section>
  );
}
