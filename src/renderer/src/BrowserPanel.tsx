// Browser tab: a normal browser for the user's own use (sign in, play music, shop). The pages are native views owned by the main
// process and laid over the placeholder below; this component only sends intent (address, tab and nav actions) and the on-screen
// rectangle of the placeholder. A native view always paints above the page's DOM, so the view is hidden whenever a menu, dialog or
// the start page needs the space, and whenever this panel is not the one on screen.
import { useEffect, useRef, useState } from 'react';
import { useApi, useIsActive } from './project-api';
import { Icon } from './icons';
import type { WebState } from '../../shared/schemas/web';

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
  const [railCollapsed, setRailCollapsed] = useState<boolean>(() => {
    try { return localStorage.getItem('orbyte:browser-rail') === 'collapsed'; } catch { return false; }
  });
  const toggleRail = () => {
    setRailCollapsed((v) => {
      try { localStorage.setItem('orbyte:browser-rail', v ? 'open' : 'collapsed'); } catch { /* storage can be blocked */ }
      return !v;
    });
  };
  const me = useRef(Symbol('browser-panel'));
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
      const visible = onScreen && !startOpen.current && !document.querySelector(OVERLAYS);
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
        mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-resizing'] });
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
  useEffect(() => report.current(), [projectActive, onStart, st.activeTab]);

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

  return (
    <section className="browser-panel" aria-label="Browser">
      <nav className="browser-rail" data-collapsed={railCollapsed} aria-label="Browser tabs">
        <div className="browser-rail-head">
          <button type="button" className="icon-btn ghost" aria-label={railCollapsed ? 'Expand tab list' : 'Collapse tab list'} title={railCollapsed ? 'Expand tab list' : 'Collapse tab list'} onClick={toggleRail}>
            <Icon name="sidebar" />
          </button>
          <button type="button" className="browser-newtab" aria-label="New browser tab" title="New tab" onClick={() => void run(api.web.tab({ action: 'new' }))}>
            <Icon name="plus" />
            {railCollapsed ? null : <span>New tab</span>}
          </button>
          <button type="button" className="browser-newtab browser-private" aria-label="New private tab" title="Private tab: nothing is kept after it closes" onClick={() => void run(api.web.tab({ action: 'private' }))}>
            <Icon name="lock" />
            {railCollapsed ? null : <span>Private</span>}
          </button>
        </div>
        <div className="browser-tabs" role="tablist" aria-label="Open tabs" aria-orientation="vertical">
          {st.tabs.map((t) => {
            const label = t.url === 'about:blank' ? 'New tab' : t.title || t.url;
            return (
              <span key={t.id} className="browser-tab" data-active={t.id === st.activeTab} data-private={t.private ? '' : undefined}>
                <button type="button" role="tab" aria-selected={t.id === st.activeTab} className="browser-tab-main" title={`${label}
${t.url}`} onClick={() => { editing.current = false; void run(api.web.tab({ action: 'select', id: t.id })); }}>
                  <span className="browser-fav" aria-hidden="true" data-loading={t.loading}>{t.loading ? '' : (label.trim()[0] ?? '·').toUpperCase()}</span>
                  {railCollapsed ? null : <span className="browser-tab-title">{t.private ? 'Private · ' : ''}{label}</span>}
                </button>
                {railCollapsed ? null : (
                  <button type="button" className="icon-btn ghost browser-tab-close" aria-label={`Close tab ${label}`} title="Close tab" onClick={() => void run(api.web.tab({ action: 'close', id: t.id }))}>
                    <Icon name="x" />
                  </button>
                )}
              </span>
            );
          })}
        </div>
      </nav>
      <div className="browser-main">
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
        <input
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
        <button type="button" className="ghost small" title="Sign out of every site and delete cookies and cache" onClick={() => void run(api.web.clear({}))}>Clear data</button>
      </form>
      {message ? <div className="browser-notice small" role="status">{message}</div> : null}
      <div className="browser-stage" ref={box}>
        {onStart ? (
          <div className="browser-start">
            <Icon name="globe" />
            <h3>Browser</h3>
            <p className="small muted">A normal browser for your own use. Sign-ins are kept on this computer between sessions. The assistant cannot see these pages. Ads and trackers from common ad networks are blocked. Private tabs keep nothing. Downloads, camera, microphone and location are blocked, and protected video (DRM) is not supported.</p>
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
    </section>
  );
}
