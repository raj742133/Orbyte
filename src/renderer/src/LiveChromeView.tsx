// Live Chrome: a real headless Chrome shown as frames, with mouse/keyboard forwarded to the page and multiple tabs.
// Main owns Chrome and every navigation decision; this component only draws JPEG frames and sends coordinates and keys.
import { useEffect, useRef, useState } from 'react';
import { Icon } from './icons';
import { useApi } from './project-api';
import { orderedSender } from './ordered-send';
import type { ChromeFrame, ChromeInput, ChromeState } from '../../shared/schemas/chrome';

const OFF: ChromeState = { running: false, tabs: [], active: null, message: null };
const mods = (e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) => (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);

export function LiveChromeView() {
  const api = useApi();
  const [st, setSt] = useState<ChromeState>(OFF);
  const [addr, setAddr] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [full, setFull] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const img = useRef<HTMLImageElement>(null);
  const frame = useRef<{ w: number; h: number }>({ w: 1100, h: 700 });
  const editing = useRef(false);
  const lastMove = useRef(0);
  // Clicks and keys reach the page in order. A page that stops answering holds the next one up for a moment, not for good.
  const [sendInput] = useState(() =>
    orderedSender<ChromeInput>(
      (i) => Promise.race([api.chrome.input(i), new Promise((done) => setTimeout(done, 250))]),
      (a, b) => (a.kind === 'mouse' && b.kind === 'mouse' && a.type === 'move' && b.type === 'move' ? b : null),
    ),
  );
  const activeUrl = st.tabs.find((t) => t.id === st.active)?.url ?? '';

  useEffect(() => {
    if (!editing.current) setAddr(activeUrl.startsWith('about:') ? '' : activeUrl);
  }, [activeUrl]);

  useEffect(() => {
    const ev = window.orbyte.events;
    const offState = ev?.on('chrome:state-changed', (s) => setSt(s));
    const offFrame = ev?.on('chrome:frame', (f: ChromeFrame) => {
      frame.current = { w: f.width, h: f.height };
      if (img.current) img.current.src = `data:image/jpeg;base64,${f.data}`;
    });
    void api.chrome.state({}).then((r) => r.ok && setSt(r.data));
    return () => {
      offState?.();
      offFrame?.();
    };
  }, []);

  // Close Chrome when the panel goes away so a hidden view does not keep streaming frames.
  useEffect(() => () => void api.chrome.stop({}), []);

  // The page's viewport follows the size of the view.
  useEffect(() => {
    const el = box.current;
    if (!el || !st.running) return;
    let t: ReturnType<typeof setTimeout> | undefined;
    const ro = new ResizeObserver(() => {
      clearTimeout(t);
      t = setTimeout(() => {
        const r = el.getBoundingClientRect();
        const width = Math.round(Math.min(4000, Math.max(200, r.width)));
        const height = Math.round(Math.min(4000, Math.max(150, r.height)));
        void api.chrome.input({ kind: 'resize', width, height });
      }, 150);
    });
    ro.observe(el);
    return () => {
      clearTimeout(t);
      ro.disconnect();
    };
  }, [st.running, st.active]);

  useEffect(() => {
    const on = () => setFull(document.fullscreenElement === box.current);
    document.addEventListener('fullscreenchange', on);
    return () => document.removeEventListener('fullscreenchange', on);
  }, []);

  const run = async (p: Promise<{ ok: true; data: ChromeState } | { ok: false; message: string }>) => {
    setError(null);
    const r = await p;
    if (r.ok) setSt(r.data);
    else setError(r.message);
  };
  const point = (e: { clientX: number; clientY: number }) => {
    const r = img.current!.getBoundingClientRect();
    return { x: Math.max(0, ((e.clientX - r.left) / r.width) * frame.current.w), y: Math.max(0, ((e.clientY - r.top) / r.height) * frame.current.h) };
  };
  const fullscreen = () => (document.fullscreenElement ? void document.exitFullscreen() : void box.current?.requestFullscreen());
  const btn = (e: number) => (e === 1 ? 'middle' : e === 2 ? 'right' : 'left') as 'left' | 'middle' | 'right';

  return (
    <section className="proof-panel preview-toolbar live-chrome" aria-label="Live Chrome">
      <div className="proof-head">
        <span className="state-chip" data-state={st.running ? 'ready' : 'idle'}>{st.running ? 'Chrome live' : 'Chrome off'}</span>
        <span className="small muted">{st.message ?? 'A real Chrome with a throw-away signed-out profile. Pages on this computer open freely; other sites ask first.'}</span>
        {st.running ? (
          <>
            <button type="button" className="ghost small" onClick={() => fullscreen()}>{full ? 'Exit full screen' : 'Full screen'}</button>
            <button type="button" className="ghost small" onClick={() => void run(api.chrome.stop({}))}>Close Chrome</button>
          </>
        ) : null}
      </div>
      {st.running && (
        <div className="preview-tabs" role="tablist" aria-label="Chrome tabs">
          {st.tabs.map((t) => (
            <span key={t.id} className="preview-tab" data-active={t.id === st.active}>
              <button type="button" role="tab" aria-selected={t.id === st.active} className="ghost small" title={t.url} onClick={() => { editing.current = false; void run(api.chrome.tab({ action: 'select', id: t.id })); }}>
                {t.title || t.url.replace(/^https?:\/\/[^/]+/, '') || 'New tab'}
              </button>
              {st.tabs.length > 1 && <button type="button" className="icon-btn ghost" aria-label="Close tab" title="Close tab" onClick={() => void run(api.chrome.tab({ action: 'close', id: t.id }))}><Icon name="x" /></button>}
            </span>
          ))}
          <button type="button" className="icon-btn ghost" aria-label="New Chrome tab" title="New tab" onClick={() => void run(api.chrome.tab({ action: 'new' }))}><Icon name="plus" /></button>
        </div>
      )}
      <form
        className="preview-address"
        aria-label="Chrome address"
        onSubmit={(e) => {
          e.preventDefault();
          if (!addr.trim()) return;
          editing.current = false;
          void run(st.running ? api.chrome.go({ url: addr.trim() }) : api.chrome.open({ url: addr.trim() }));
        }}
      >
        {st.running && (
          <>
            <button type="button" className="icon-btn ghost" aria-label="Chrome back" title="Back" onClick={() => void run(api.chrome.nav({ action: 'back' }))}><Icon name="chevronLeft" /></button>
            <button type="button" className="icon-btn ghost" aria-label="Chrome forward" title="Forward" onClick={() => void run(api.chrome.nav({ action: 'forward' }))}><Icon name="chevronRight" /></button>
            <button type="button" className="icon-btn ghost" aria-label="Chrome reload" title="Reload" onClick={() => void run(api.chrome.nav({ action: 'reload' }))}><Icon name="refresh" /></button>
          </>
        )}
        <input
          className="preview-address-input"
          aria-label="Chrome URL"
          spellCheck={false}
          value={addr}
          placeholder="localhost:3000 or https://…"
          onFocus={() => { editing.current = true; }}
          onBlur={() => { editing.current = false; }}
          onChange={(e) => setAddr(e.target.value)}
        />
        <button type="submit" className="ghost small" disabled={!addr.trim()}>{st.running ? 'Go' : 'Open Chrome'}</button>
      </form>
      {error ? <p className="small proof-error" role="alert">{error}</p> : null}
      {st.running && (
        <div ref={box} className="live-chrome-view" style={{ position: 'relative', width: '100%', height: full ? '100vh' : '60vh', minHeight: 240, background: '#000', overflow: 'hidden', resize: full ? 'none' : 'vertical' }}>
          <img
            ref={img}
            alt="Live Chrome page"
            draggable={false}
            tabIndex={0}
            style={{ width: '100%', height: '100%', objectFit: 'fill', display: 'block', outline: 'none', userSelect: 'none' }}
            onContextMenu={(e) => e.preventDefault()}
            onMouseDown={(e) => {
              e.currentTarget.focus();
              sendInput({ kind: 'mouse', type: 'down', ...point(e), button: btn(e.button), clicks: Math.min(3, Math.max(1, e.detail)), modifiers: mods(e) });
            }}
            onMouseUp={(e) => sendInput({ kind: 'mouse', type: 'up', ...point(e), button: btn(e.button), clicks: Math.min(3, Math.max(1, e.detail)), modifiers: mods(e) })}
            onMouseMove={(e) => {
              const now = performance.now();
              if (now - lastMove.current < 50) return;
              lastMove.current = now;
              sendInput({ kind: 'mouse', type: 'move', ...point(e), modifiers: mods(e) });
            }}
            onWheel={(e) => sendInput({ kind: 'wheel', ...point(e), dx: Math.max(-5000, Math.min(5000, e.deltaX)), dy: Math.max(-5000, Math.min(5000, e.deltaY)) })}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && document.fullscreenElement) return; // the browser leaves full screen on Esc
              if (e.key.length > 32) return;
              e.preventDefault();
              sendInput({ kind: 'key', type: 'down', key: e.key, code: e.code, modifiers: mods(e) });
            }}
            onKeyUp={(e) => {
              if (e.key.length > 32) return;
              e.preventDefault();
              sendInput({ kind: 'key', type: 'up', key: e.key, code: e.code, modifiers: mods(e) });
            }}
          />
        </div>
      )}
    </section>
  );
}
