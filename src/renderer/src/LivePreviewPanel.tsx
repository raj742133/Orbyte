// Live Preview controls. The main process runs the project's dev script and opens the page in a separate,
// isolated window; this panel only starts/stops it and shows state and captured diagnostics.
import { Button } from '@astryxdesign/core/Button';
import { useApi, useProjectId } from './project-api';
import { insertIntoPrompt } from './projects-context';
import { GO_PANE_EVENT } from './app-shortcuts';
import { parsePicked, pointFixPrompt, type PickedElement } from './point-fix';
import { useEffect, useRef, useState } from 'react';
import type { PreviewStatus } from '../../shared/schemas/preview';
import { Icon } from './icons';

const IDLE: PreviewStatus = { state: 'idle', origin: null, message: null, warnings: [], diagnostics: [], dropped: 0 };
const LABEL = { idle: 'Not running', starting: 'Starting…', ready: 'Running', failed: 'Failed' } as const;

export function LivePreviewPanel() {
  const api = useApi();
  const [status, setStatus] = useState<PreviewStatus>(IDLE);
  const [error, setError] = useState<string | null>(null);
  const [addr, setAddr] = useState('');
  const [findText, setFindText] = useState('');
  const [shot, setShot] = useState<{ dataUrl: string; width: number; height: number } | null>(null);
  const [tool, setTool] = useState<'text' | 'ax' | 'click' | 'type' | 'console' | 'network'>('text');
  const [selector, setSelector] = useState('');
  const [typed, setTyped] = useState('');
  const [toolOut, setToolOut] = useState<string | null>(null);
  const [readUrl, setReadUrl] = useState('');
  const [reading, setReading] = useState(false);
  const [attach, setAttach] = useState('');
  const [page, setPage] = useState<{ url: string; title: string; text: string; truncated: boolean } | null>(null);
  const editing = useRef(false);
  const projectId = useProjectId();
  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState<PickedElement | null>(null);
  const [fixAsk, setFixAsk] = useState('');
  const pick = async () => {
    setError(null);
    setPicking(true);
    const r = await api.preview.inspect({ action: 'pick' });
    setPicking(false);
    if (!r.ok) return setError(r.message);
    const el = parsePicked(r.data.content);
    if (!el) return setError('That pick did not come back as an element. Try again.');
    setPicked(el);
    setFixAsk('');
  };
  const sendFix = () => {
    if (!picked || !fixAsk.trim()) return;
    window.dispatchEvent(new CustomEvent(GO_PANE_EVENT, { detail: { projectId, area: 'assistant' } }));
    insertIntoPrompt(projectId, pointFixPrompt(picked, fixAsk, status.origin), true);
    setPicked(null);
  };
  const activeUrl = status.tabs?.find((t) => t.id === status.activeTab)?.url ?? '';
  useEffect(() => {
    if (!editing.current) setAddr(activeUrl);
  }, [activeUrl]);
  const live = status.state === 'starting' || status.state === 'ready';
  // A preview started elsewhere (another panel, an agent, voice) shows its real state when this panel opens.
  useEffect(() => {
    let off = false;
    void api.preview.status({}).then((r) => !off && r.ok && setStatus(r.data));
    return () => {
      off = true;
    };
  }, [api]);

  useEffect(() => {
    if (!live) return;
    let off = false;
    const tick = async () => {
      const r = await api.preview.status({});
      if (!off && r.ok) setStatus(r.data);
    };
    const id = setInterval(() => void tick(), 1000);
    return () => {
      off = true;
      clearInterval(id);
    };
  }, [live]);

  const start = async () => {
    setError(null);
    const r = await api.preview.start({});
    if (r.ok) setStatus(r.data);
    else setError(r.message);
  };
  const nav = async (action: 'back' | 'forward' | 'reload') => {
    const r = await api.preview.nav({ action });
    if (r.ok) setStatus(r.data);
  };
  const device = async (d: 'desktop' | 'tablet' | 'mobile') => {
    const r = await api.preview.device({ device: d });
    if (r.ok) setStatus(r.data);
  };
  const tab = async (action: 'new' | 'select' | 'close', id?: number) => {
    setError(null);
    editing.current = false;
    const r = await api.preview.tab(id === undefined ? { action } : { action, id });
    if (r.ok) setStatus(r.data);
    else setError(r.message);
  };
  const go = async () => {
    setError(null);
    const r = await api.preview.go({ url: addr });
    if (r.ok) {
      editing.current = false;
      setStatus(r.data);
    } else setError(r.message);
  };
  const zoom = async (action: 'in' | 'out' | 'reset') => {
    const r = await api.preview.zoom({ action });
    if (r.ok) setStatus(r.data);
  };
  const find = async (action: 'find' | 'next' | 'prev' | 'clear', text?: string) => {
    const r = await api.preview.find(text === undefined ? { action } : { action, text });
    if (r.ok) setStatus(r.data);
  };
  const devtools = async () => {
    const r = await api.preview.devtools({ action: status.devtools ? 'close' : 'open' });
    if (r.ok) setStatus(r.data);
  };
  const takeShot = async () => {
    setError(null);
    const r = await api.preview.shot({});
    if (r.ok) setShot(r.data);
    else setError(r.message);
  };
  const runTool = async () => {
    setError(null);
    const r = await api.preview.inspect({ action: tool, ...(selector ? { selector } : {}), ...(tool === 'type' ? { text: typed } : {}) });
    if (r.ok) setToolOut(r.data.content + (r.data.truncated ? '\n[truncated]' : ''));
    else setError(r.message);
  };
  // Reads a page through headless Chrome. Main asks for a native approval per non-loopback origin; we only show the result.
  const readPage = async () => {
    if (!readUrl.trim() || reading) return;
    setReading(true);
    setError(null);
    const r = await api.browser.read({ url: readUrl.trim() });
    setReading(false);
    if (r.ok) setPage(r.data);
    else {
      setPage(null);
      setError(r.message);
    }
  };
  // Attach to a localhost server started elsewhere. Main shows a native confirmation once per origin.
  const attachServer = async () => {
    if (!attach.trim()) return;
    setError(null);
    const r = await api.preview.open({ url: attach.trim() });
    if (r.ok) {
      setStatus(r.data);
      setAttach('');
    } else setError(r.message);
  };
  const fullscreen = async () => {
    const r = await api.preview.fullscreen({ on: !status.fullscreen });
    if (r.ok) setStatus(r.data);
  };
  const stop = async () => {
    const r = await api.preview.stop({});
    if (r.ok) setStatus(r.data);
  };

  return (
    <section className="proof-panel preview-toolbar" aria-label="Dev server">
      <div className="proof-head">
        <span className="state-chip" data-state={status.state} data-testid="preview-state">
          {LABEL[status.state]}
        </span>
        <span className="preview-url small muted" title={status.origin ?? undefined}>
          {status.origin ?? 'No dev server running'}
          {status.message ? ` — ${status.message}` : ''}
        </span>
        {status.state === 'ready' && (
          <span className="preview-nav">
            <button type="button" className="icon-btn ghost" aria-label="Back" title="Back" disabled={!status.canGoBack} onClick={() => void nav('back')}><Icon name="chevronLeft" /></button>
            <button type="button" className="icon-btn ghost" aria-label="Forward" title="Forward" disabled={!status.canGoForward} onClick={() => void nav('forward')}><Icon name="chevronRight" /></button>
            <button type="button" className="icon-btn ghost" aria-label="Reload" title="Reload" onClick={() => void nav('reload')}><Icon name="refresh" /></button>
            <button type="button" className="ghost small" aria-pressed={!!status.fullscreen} title="Full screen (Esc or F11 inside the page also leaves it)" onClick={() => void fullscreen()}>{status.fullscreen ? 'Exit full screen' : 'Full screen'}</button>
            <select className="preview-device" aria-label="Window size" defaultValue="desktop" onChange={(e) => void device(e.target.value as 'desktop' | 'tablet' | 'mobile')}>
              <option value="desktop">Desktop</option>
              <option value="tablet">Tablet 768×1024</option>
              <option value="mobile">Mobile 375×812</option>
            </select>
          </span>
        )}
        {live ? (
          <Button variant="ghost" label="Stop" onClick={() => void stop()} />
        ) : (
          <Button variant="ghost" label="Start dev server" onClick={() => void start()} tooltip="Runs this project's dev script and opens the page it serves in a separate, isolated window. It executes code from the open folder." />
        )}
      </div>
      {status.state === 'ready' && (
        <>
          <div className="preview-tabs" role="tablist" aria-label="Preview tabs">
            {(status.tabs ?? []).map((t) => (
              <span key={t.id} className="preview-tab" data-active={t.id === status.activeTab}>
                <button type="button" role="tab" aria-selected={t.id === status.activeTab} className="ghost small" title={t.url} onClick={() => void tab('select', t.id)}>
                  {t.loading ? <span className="preview-tab-loading" role="status" aria-label="Loading">⟳ </span> : null}
                  {t.error ? <span className="preview-tab-error" role="img" aria-label={`Failed: ${t.error}`} title={t.error}>⚠ </span> : null}
                  {t.title || t.url.replace(/^https?:\/\/[^/]+/, '') || 'Tab'}
                </button>
                {(status.tabs?.length ?? 0) > 1 && <button type="button" className="icon-btn ghost" aria-label="Close tab" title="Close tab" onClick={() => void tab('close', t.id)}><Icon name="x" /></button>}
              </span>
            ))}
            <button type="button" className="icon-btn ghost" aria-label="New tab" title="New tab" onClick={() => void tab('new')}>+</button>
          </div>
          <form className="preview-address" onSubmit={(e) => { e.preventDefault(); void go(); }}>
            <input
              className="preview-address-input"
              aria-label="Address"
              spellCheck={false}
              value={addr}
              placeholder={`Path or URL on ${status.origin ?? 'the dev server'}`}
              onFocus={() => { editing.current = true; }}
              onBlur={() => { editing.current = false; }}
              onChange={(e) => setAddr(e.target.value)}
            />
          </form>
          <div className="preview-find" role="search" aria-label="Page tools">
            <input
              className="preview-address-input"
              aria-label="Find in page"
              spellCheck={false}
              value={findText}
              placeholder="Find in page"
              onChange={(e) => {
                setFindText(e.target.value);
                void find('find', e.target.value);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void find(e.shiftKey ? 'prev' : 'next');
                if (e.key === 'Escape') {
                  setFindText('');
                  void find('clear');
                }
              }}
            />
            <span className="small muted" data-testid="preview-find-count">{status.find && findText ? `${status.find.active}/${status.find.matches}` : ''}</span>
            <button type="button" className="icon-btn ghost" aria-label="Previous match" title="Previous match" disabled={!findText} onClick={() => void find('prev')}>↑</button>
            <button type="button" className="icon-btn ghost" aria-label="Next match" title="Next match" disabled={!findText} onClick={() => void find('next')}>↓</button>
            <span className="preview-zoom">
              <button type="button" className="icon-btn ghost" aria-label="Zoom out" title="Zoom out" onClick={() => void zoom('out')}><Icon name="minus" /></button>
              <button type="button" className="ghost small" aria-label="Reset zoom" title="Reset zoom" data-testid="preview-zoom" onClick={() => void zoom('reset')}>{Math.round((status.zoom ?? 1) * 100)}%</button>
              <button type="button" className="icon-btn ghost" aria-label="Zoom in" title="Zoom in" onClick={() => void zoom('in')}><Icon name="plus" /></button>
            </span>
          </div>
          {picked ? (
            <form className="point-fix" aria-label="Fix this element" onSubmit={(e) => { e.preventDefault(); sendFix(); }}>
              <p className="small">
                <strong>{picked.selector.split(' > ').pop()}</strong>
                {picked.text ? <span className="muted"> · “{picked.text.slice(0, 80)}”</span> : null}
              </p>
              <input
                className="preview-address-input"
                aria-label="What should change"
                autoFocus
                maxLength={2000}
                value={fixAsk}
                placeholder="What should change? e.g. make this button full width on mobile"
                onChange={(e) => setFixAsk(e.target.value)}
              />
              <div className="point-fix-actions">
                <button type="submit" className="btn small" disabled={!fixAsk.trim()}>Ask the agent to fix</button>
                <button type="button" className="ghost small" onClick={() => setPicked(null)}>Cancel</button>
              </div>
            </form>
          ) : null}
          <div className="preview-find" role="group" aria-label="Inspect tools">
            <button type="button" className="ghost small" aria-pressed={!!status.devtools} onClick={() => void devtools()}>DevTools</button>
            <button type="button" className="ghost small" onClick={() => void takeShot()}>Screenshot</button>
            <button type="button" className="ghost small" aria-pressed={picking} disabled={picking} onClick={() => void pick()} title="Click an element in the preview window, then say what should change. The agent gets the element's selector, text, HTML and styles.">
              {picking ? 'Click an element… (Esc cancels)' : 'Point and fix'}
            </button>
            <select className="preview-device" aria-label="Inspect action" value={tool} onChange={(e) => setTool(e.target.value as typeof tool)}>
              <option value="text">Read text</option>
              <option value="ax">Accessibility tree</option>
              <option value="console">Console</option>
              <option value="network">Network</option>
              <option value="click">Click</option>
              <option value="type">Type</option>
            </select>
            {(tool === 'click' || tool === 'type') && (
              <input className="preview-address-input" aria-label="Selector" spellCheck={false} placeholder="CSS selector" value={selector} onChange={(e) => setSelector(e.target.value)} />
            )}
            {tool === 'type' && (
              <input className="preview-address-input" aria-label="Text to type" spellCheck={false} placeholder="Text" value={typed} onChange={(e) => setTyped(e.target.value)} />
            )}
            <button type="button" className="ghost small" onClick={() => void runTool()}>Run</button>
          </div>
          {shot ? (
            <figure className="preview-shot">
              <img src={shot.dataUrl} alt={`Preview screenshot ${shot.width}×${shot.height}`} />
              <button type="button" className="ghost small" onClick={() => setShot(null)}>Dismiss screenshot</button>
            </figure>
          ) : null}
          {toolOut !== null ? <pre className="proof-evidence" aria-label="Inspect output">{toolOut}</pre> : null}
        </>
      )}
      {!live && (
        <form className="preview-address" aria-label="Open a local server" onSubmit={(e) => { e.preventDefault(); void attachServer(); }}>
          <input className="preview-address-input" aria-label="Local server to open" spellCheck={false} value={attach} placeholder="Open a server from another IDE, localhost:5173" onChange={(e) => setAttach(e.target.value)} />
          <button type="submit" className="ghost small" disabled={!attach.trim()} title="Opens a server on this computer in the isolated preview window. You confirm each new address once.">Open</button>
        </form>
      )}
      <form className="preview-address" aria-label="Read a web page" onSubmit={(e) => { e.preventDefault(); void readPage(); }}>
        <input
          className="preview-address-input"
          aria-label="Page to read in headless Chrome"
          spellCheck={false}
          value={readUrl}
          placeholder="Read a web page (headless Chrome), https://…"
          onChange={(e) => setReadUrl(e.target.value)}
        />
        <button type="submit" className="ghost small" disabled={reading || !readUrl.trim()} title="Loads the page in a separate signed-out Chrome. A site that is not on this computer needs your approval first.">{reading ? 'Reading…' : 'Read'}</button>
      </form>
      {page ? (
        <figure className="preview-shot">
          <figcaption className="small muted">Untrusted page text from {page.url}{page.truncated ? ' (cut off)' : ''}</figcaption>
          <pre className="proof-evidence" aria-label="Page text" data-testid="browser-page-text">{`${page.title}

${page.text}`}</pre>
          <button type="button" className="ghost small" onClick={() => setPage(null)}>Dismiss</button>
        </figure>
      ) : null}
      {error ? <p className="small proof-error" role="alert">{error}</p> : null}
      {status.warnings.map((w) => (
        <p key={w} className="small proof-unverified" role="alert">{w}</p>
      ))}
      {status.diagnostics.length ? (
        <details>
          <summary className="small muted">
            Diagnostics ({status.diagnostics.length}
            {status.dropped ? `, ${status.dropped} older dropped` : ''})
          </summary>
          <pre className="proof-evidence">{status.diagnostics.map((d) => `[${d.kind}] ${d.text}`).join('\n')}</pre>
        </details>
      ) : null}
    </section>
  );
}
