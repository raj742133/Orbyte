import { FitAddon } from '@xterm/addon-fit';
import { useIsActive, useProjectId } from './project-api';
import { clampFont, findInLines, findPaths, OPEN_PATH_EVENT, TERM_FONT, type OpenPathDetail } from './term-links';
import { addLocalServers, clearLocalServers, findLocalUrls, localServers, OPEN_LOCAL_URL_EVENT, shortUrl, subscribeLocalServers, urlScanner, type OpenLocalUrlDetail } from './local-servers';

const FONT_KEY = 'orbyte:term-font';
const savedFont = (): number => {
  try {
    return clampFont(Number(localStorage.getItem(FONT_KEY)) || TERM_FONT.base);
  } catch {
    return TERM_FONT.base;
  }
};
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { createPortal } from 'react-dom';
import { useCallback, useEffect, useImperativeHandle, useRef, useState, useSyncExternalStore, type Ref } from 'react';
import { MAX_TERMINAL_INPUT } from '../../shared/schemas/terminal';
import { orderedSender, textChunks } from './ordered-send';
import type { OrbyteBridge } from '../../shared/ipc/api';
import { SIGN_IN_EVENT, signInRequest } from './AssistantPane';
import { NEW_SHELL_EVENT } from './app-shortcuts';
import { Icon } from './icons';

/** xterm colours from the theme tokens, so the terminal follows dark/light like the rest of the shell. */
function xtermTheme() {
  const css = getComputedStyle(document.documentElement);
  const v = (n: string) => css.getPropertyValue(n).trim() || undefined;
  return {
    background: v('--code-bg') ?? v('--surface-0'),
    foreground: v('--text-primary'),
    cursor: v('--accent-solid'),
    cursorAccent: v('--code-bg') ?? v('--surface-0'),
    selectionBackground: v('--border-strong'),
    black: v('--term-black'),
    red: v('--term-red'),
    green: v('--term-green'),
    yellow: v('--term-yellow'),
    blue: v('--term-blue'),
    magenta: v('--term-magenta'),
    cyan: v('--term-cyan'),
    white: v('--term-white'),
    brightBlack: v('--text-faint'),
    brightRed: v('--term-red'),
    brightGreen: v('--term-green'),
    brightYellow: v('--term-yellow'),
    brightBlue: v('--term-blue'),
    brightMagenta: v('--term-magenta'),
    brightCyan: v('--term-cyan'),
    brightWhite: v('--text-primary'),
  };
}

type Status =
  | { kind: 'idle' }
  | { kind: 'running'; id: number; pid: number; shell: string }
  | { kind: 'exited'; code: number | null };

const openLocal = (projectId: string, url: string) =>
  window.dispatchEvent(new CustomEvent<OpenLocalUrlDetail>(OPEN_LOCAL_URL_EVENT, { detail: { projectId, url } }));

interface ViewCtl {
  start(): Promise<void>;
  kill(): Promise<void>;
  /** Runs the fixed command `agy` (nothing from the page) in this session, starting it first if needed. */
  signIn(cmd: string): Promise<void>;
  focus(): void;
}

interface Tab {
  key: number;
  status: Status;
}

/** One PTY session with its own xterm. Output arrives only through the 'terminal:data' / 'terminal:exit' events. */
function TerminalView({
  api,
  active,
  ctl,
  onStatus,
  onError,
}: {
  api: OrbyteBridge;
  active: boolean;
  ctl: Ref<ViewCtl>;
  onStatus: (s: Status) => void;
  onError: (message: string | null) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const term = useRef<Terminal | null>(null);
  const fit = useRef<FitAddon | null>(null);
  const idRef = useRef<number | null>(null);
  const [phase, setPhase] = useState<'idle' | 'starting' | 'running' | 'exited'>('idle');
  const phaseRef = useRef(phase);
  const goTo = (p: typeof phase) => {
    phaseRef.current = p;
    setPhase(p);
  };
  /** Keys pressed while the shell is still starting; sent once it is up. */
  const typedAhead = useRef('');
  const sender = useRef<{ id: number; push: (data: string) => void } | null>(null);
  const startRef = useRef<() => Promise<void>>(async () => undefined);
  const report = useRef(onStatus);
  report.current = onStatus;
  const projectId = useProjectId();
  const [findOpen, setFindOpen] = useState(false);
  const [findQ, setFindQ] = useState('');
  const [findNote, setFindNote] = useState('');
  const findAt = useRef({ row: -1, col: -1 });
  const findInput = useRef<HTMLInputElement>(null);
  const findNext = (back = false) => {
    const t = term.current;
    if (!t || !findQ) return;
    const b = t.buffer.active;
    const lines: string[] = [];
    for (let i = 0; i < b.length; i++) lines.push(b.getLine(i)?.translateToString(true) ?? '');
    const start = findAt.current.row < 0 ? { row: back ? 0 : b.length - 1, col: back ? 0 : Number.MAX_SAFE_INTEGER } : findAt.current;
    const hit = findInLines(lines, findQ, start, back);
    if (!hit) {
      t.clearSelection();
      setFindNote('No matches');
      return;
    }
    findAt.current = hit;
    setFindNote('');
    t.select(hit.col, hit.row, findQ.length);
    t.scrollToLine(Math.max(0, hit.row - Math.floor(t.rows / 2)));
  };

  useEffect(() => {
    const t = new Terminal({
      convertEol: false,
      cursorBlink: true,
      fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--font-mono').trim() || undefined,
      fontSize: savedFont(),
      scrollback: 5000,
      theme: xtermTheme(),
    });
    const themeObserver = new MutationObserver(() => (t.options.theme = xtermTheme()));
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-design', 'data-palette'] });
    const f = new FitAddon();
    t.loadAddon(f);
    t.open(host.current!);
    term.current = t;
    fit.current = f;
    // Terminal shortcuts (Ctrl on Windows/Linux, Cmd on macOS): find, clear, font size. Everything else goes to the shell;
    // plain Ctrl+K stays the shell's kill-line, so clear is Ctrl+Shift+K there.
    const mac = navigator.platform.toLowerCase().includes('mac');
    t.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown') return true;
      const mod = mac ? e.metaKey : e.ctrlKey;
      if (!mod || e.altKey) return true;
      const k = e.key.toLowerCase();
      const setFont = (n: number) => {
        t.options.fontSize = clampFont(n);
        try { localStorage.setItem(FONT_KEY, String(t.options.fontSize)); } catch { /* ignore */ }
        try { f.fit(); } catch { /* hidden */ }
      };
      // Copy: Ctrl+C copies when text is selected (otherwise it is the shell's interrupt); Ctrl+Shift+C always copies.
      // Paste: Ctrl+Shift+V (and Ctrl+V, which xterm already turns into a paste event).
      if (k === 'c' && (e.shiftKey || t.hasSelection())) {
        if (t.hasSelection()) void navigator.clipboard?.writeText(t.getSelection()).catch(() => undefined);
        t.clearSelection();
      } else if (k === 'v' && e.shiftKey) {
        void navigator.clipboard?.readText().then((txt) => txt && t.paste(txt)).catch(() => undefined);
      } else if (k === 'f' && !e.shiftKey) {
        setFindOpen(true);
        requestAnimationFrame(() => findInput.current?.select());
      } else if (k === 'k' && (mac ? !e.shiftKey : e.shiftKey)) t.clear();
      else if (k === '=' || k === '+') setFont((t.options.fontSize ?? TERM_FONT.base) + 1);
      else if (k === '-') setFont((t.options.fontSize ?? TERM_FONT.base) - 1);
      else if (k === '0') setFont(TERM_FONT.base);
      else return true;
      e.preventDefault();
      return false;
    });
    // Right-click: copy the selection if there is one, otherwise paste (the Windows Terminal convention).
    const termEl = t.element;
    const onContext = (ev: MouseEvent) => {
      ev.preventDefault();
      if (t.hasSelection()) {
        void navigator.clipboard?.writeText(t.getSelection()).catch(() => undefined);
        t.clearSelection();
      } else void navigator.clipboard?.readText().then((txt) => txt && t.paste(txt)).catch(() => undefined);
    };
    termEl?.addEventListener('contextmenu', onContext);
    // Ctrl/Cmd+click a file path in the output to open it in the editor (at its line when one is given), or a local address to
    // open it in the Browser.
    const links = t.registerLinkProvider({
      provideLinks(y, done) {
        const text = t.buffer.active.getLine(y - 1)?.translateToString(true) ?? '';
        const sites = findLocalUrls(text);
        const hits = findPaths(text).filter((h) => !sites.some((s) => h.start < s.end && s.start < h.end));
        const siteLinks = sites.map((h) => ({
          range: { start: { x: h.start + 1, y }, end: { x: h.end, y } },
          text: h.url,
          decorations: { underline: true, pointerCursor: true },
          activate: (e: MouseEvent) => {
            if (e.ctrlKey || e.metaKey) openLocal(projectId, h.url);
          },
        }));
        done(hits.length || sites.length ? [...siteLinks, ...hits.map((h) => ({
          range: { start: { x: h.start + 1, y }, end: { x: h.end, y } },
          text: text.slice(h.start, h.end),
          decorations: { underline: true, pointerCursor: true },
          activate: (e: MouseEvent) => {
            if (!(e.ctrlKey || e.metaKey)) return;
            const detail: OpenPathDetail = { projectId, path: h.path, ...(h.line ? { line: h.line } : {}) };
            window.dispatchEvent(new CustomEvent(OPEN_PATH_EVENT, { detail }));
          },
        }))] : undefined);
      },
    });

    // Addresses of dev servers this terminal starts. Ctrl+C stops the running command, so its addresses go too.
    const scan = urlScanner();
    const forget = () => {
      scan.reset();
      clearLocalServers(projectId, scan);
    };
    const input = t.onData((data) => {
      const id = idRef.current;
      if (data === '\x03') forget();
      if (id != null) send(id, data);
      else if (phaseRef.current === 'starting') typedAhead.current = (typedAhead.current + data).slice(0, MAX_TERMINAL_INPUT);
      else if (data === '\r') void startRef.current(); // no shell yet, or it exited: Enter starts one
    });
    const offData = api.events.on('terminal:data', (e) => {
      if (e.id !== idRef.current) return;
      t.write(e.data);
      const found = scan.push(e.data);
      if (found.length) addLocalServers(projectId, scan, found);
    });
    const offExit = api.events.on('terminal:exit', (e) => {
      if (e.id !== idRef.current) return;
      idRef.current = null;
      forget();
      goTo('exited');
      report.current({ kind: 'exited', code: e.exitCode });
    });
    const ro = new ResizeObserver(() => {
      try {
        f.fit();
      } catch {
        return; // hidden or zero-size
      }
      const id = idRef.current;
      if (id != null) void api.terminal.resize({ id, cols: Math.max(2, t.cols), rows: Math.max(1, t.rows) });
    });
    ro.observe(host.current!);

    return () => {
      themeObserver.disconnect();
      ro.disconnect();
      input.dispose();
      links.dispose();
      termEl?.removeEventListener('contextmenu', onContext);
      offData();
      offExit();
      forget();
      if (idRef.current != null) void api.terminal.kill({ id: idRef.current });
      idRef.current = null;
      t.dispose();
    };
  }, [api]);

  // One queue per shell, so a write stuck in an old one never holds up the next.
  function send(id: number, data: string) {
    if (sender.current?.id !== id) {
      sender.current = {
        id,
        push: orderedSender<string>(
          (d) => api.terminal.write({ id, data: d }),
          (a, b) => (a.length + b.length <= MAX_TERMINAL_INPUT ? a + b : null),
        ),
      };
    }
    textChunks(data, MAX_TERMINAL_INPUT).forEach(sender.current.push);
  }

  async function start() {
    const t = term.current!;
    if (phaseRef.current === 'starting' || idRef.current != null) return;
    goTo('starting');
    typedAhead.current = '';
    t.focus();
    try {
      fit.current?.fit();
    } catch {
      /* keep defaults */
    }
    t.reset();
    const r = await api.terminal.create({ cols: Math.max(2, t.cols), rows: Math.max(1, t.rows) });
    if (!r.ok) {
      goTo('idle');
      onError(r.message || 'The terminal could not be started.');
      return;
    }
    onError(null);
    idRef.current = r.data.id;
    goTo('running');
    report.current({ kind: 'running', id: r.data.id, pid: r.data.pid, shell: r.data.shell });
    if (typedAhead.current) send(r.data.id, typedAhead.current);
    typedAhead.current = '';
    t.focus();
  }
  startRef.current = start;

  useImperativeHandle(ctl, () => ({
    start,
    async kill() {
      const id = idRef.current;
      if (id == null) return;
      const r = await api.terminal.kill({ id });
      if (!r.ok) onError(r.message || 'The terminal could not be stopped.');
      else if (r.data.survivors > 0) onError(`${r.data.survivors} child process(es) survived termination.`);
    },
    async signIn(cmd: string) {
      if (idRef.current == null) await start();
      const id = idRef.current;
      if (id != null) send(id, cmd + String.fromCharCode(13));
    },
    focus: () => term.current?.focus(),
  }));

  // A hidden session has zero size; refit when it is shown again.
  useEffect(() => {
    if (!active) return;
    const h = requestAnimationFrame(() => {
      try {
        fit.current?.fit();
      } catch {
        /* hidden */
      }
    });
    return () => cancelAnimationFrame(h);
  }, [active]);

  return (
    <>
      {findOpen && active ? (
        <div className="term-find" role="search" aria-label="Find in terminal">
          <input
            ref={findInput}
            aria-label="Find in terminal"
            placeholder="Find"
            value={findQ}
            onChange={(e) => {
              setFindQ(e.target.value);
              findAt.current = { row: -1, col: -1 };
              setFindNote('');
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') findNext(e.shiftKey);
              else if (e.key === 'Escape') {
                setFindOpen(false);
                term.current?.clearSelection();
                term.current?.focus();
              }
            }}
          />
          <span className="small muted" role="status">{findNote}</span>
          <button type="button" className="icon-btn ghost" aria-label="Previous match" onClick={() => findNext(true)}><Icon name="chevronLeft" /></button>
          <button type="button" className="icon-btn ghost" aria-label="Next match" onClick={() => findNext(false)}><Icon name="chevronRight" /></button>
          <button type="button" className="icon-btn ghost" aria-label="Close find" onClick={() => { setFindOpen(false); term.current?.focus(); }}><Icon name="x" /></button>
        </div>
      ) : null}
      <div
        ref={host}
        className="terminal-host"
        data-testid="terminal-host"
        data-idle={phase === 'idle' || phase === 'starting' ? 'true' : undefined}
        hidden={!active}
      />
      {active && phase === 'idle' ? (
        <div className="terminal-start">
          <button type="button" className="btn" onClick={() => void start()}>
            <Icon name="terminal" /> Start terminal
          </button>
          <span className="small muted">Opens your shell in this project folder.</span>
        </div>
      ) : null}
      {active && phase === 'exited' ? (
        <div className="terminal-ended">
          <span className="small muted">The shell has ended.</span>
          <button type="button" className="btn" onClick={() => void start()}>Start again</button>
        </div>
      ) : null}
    </>
  );
}

/** Several PTY sessions in tabs (the main process allows up to 8). */
export function TerminalPane({ api, headSlot = null }: { api: OrbyteBridge; headSlot?: HTMLElement | null }) {
  const [tabs, setTabs] = useState<Tab[]>([{ key: 1, status: { kind: 'idle' } }]);
  const [activeKey, setActiveKey] = useState(1);
  const [error, setError] = useState<string | null>(null);
  const nextKey = useRef(2);
  const ctls = useRef(new Map<number, ViewCtl>());
  const activeRef = useRef(activeKey);
  activeRef.current = activeKey;

  const setStatus = useCallback((key: number, status: Status) => {
    setTabs((ts) => ts.map((t) => (t.key === key ? { ...t, status } : t)));
  }, []);

  const active = tabs.find((t) => t.key === activeKey) ?? tabs[0]!;
  const status = active.status;

  const ctlFor = (key: number): Ref<ViewCtl> => (c) => {
    if (c) ctls.current.set(key, c);
    else ctls.current.delete(key);
  };

  // A tab is added, then started once its view has mounted.
  const [pendingStart, setPendingStart] = useState<number | null>(null);
  useEffect(() => {
    if (pendingStart == null) return;
    const c = ctls.current.get(pendingStart);
    setPendingStart(null);
    if (c) void c.start();
  }, [pendingStart]);

  function addTab() {
    if (tabs.length >= 8) {
      setError('At most 8 terminals can be open.');
      return;
    }
    const key = nextKey.current++;
    setTabs((ts) => [...ts, { key, status: { kind: 'idle' } }]);
    setActiveKey(key);
    setPendingStart(key);
  }

  /** The toolbar button: reuse the tab when it has no shell, otherwise open another tab. */
  function newTerminal() {
    if (status.kind === 'running') addTab();
    else void ctls.current.get(active.key)?.start();
  }
  // Ctrl+Shift+N (app-wide): a new shell in this project's Terminal.
  const shellProject = useProjectId();
  const servers = useSyncExternalStore(subscribeLocalServers, () => localServers(shellProject));
  const newest = servers[servers.length - 1];
  const newTerminalRef = useRef(newTerminal);
  newTerminalRef.current = newTerminal;
  useEffect(() => {
    const h = (e: Event) => {
      if ((e as CustomEvent<{ projectId: string }>).detail.projectId === shellProject) newTerminalRef.current();
    };
    window.addEventListener(NEW_SHELL_EVENT, h);
    return () => window.removeEventListener(NEW_SHELL_EVENT, h);
  }, [shellProject]);

  function closeTab(key: number) {
    if (tabs.length <= 1) return;
    const idx = tabs.findIndex((t) => t.key === key);
    const rest = tabs.filter((t) => t.key !== key);
    setTabs(rest);
    if (activeKey === key) setActiveKey(rest[Math.max(0, idx - 1)]!.key);
  }

  const isActiveRef = useRef(true);
  isActiveRef.current = useIsActive();
  // The Assistant's Sign in button runs `agy` in the active terminal.
  useEffect(() => {
    const run = () => {
      if (!isActiveRef.current || !signInRequest.pending) return;
      signInRequest.pending = false;
      void ctls.current.get(activeRef.current)?.signIn(signInRequest.cmd);
    };
    window.addEventListener(SIGN_IN_EVENT, run);
    run(); // the request may have been made before this panel was mounted
    return () => window.removeEventListener(SIGN_IN_EVENT, run);
  }, []);

  const header = <>
      <div className="terminal-tabs" role="tablist" aria-label="Terminals">
        {tabs.map((t, i) => (
          <div key={t.key} className="terminal-tab" data-active={t.key === activeKey ? 'true' : undefined}>
            <button
              type="button"
              role="tab"
              aria-selected={t.key === activeKey}
              className="terminal-tab-label"
              onClick={() => {
                setActiveKey(t.key);
                setTimeout(() => ctls.current.get(t.key)?.focus(), 0);
              }}
            >
              Terminal {i + 1}
              {t.status.kind === 'exited' ? ' (exited)' : ''}
            </button>
            {tabs.length > 1 && (
              <button
                type="button"
                className="icon-btn"
                aria-label={`Close terminal ${i + 1}`}
                onClick={() => {
                  void ctls.current.get(t.key)?.kill();
                  closeTab(t.key);
                }}
              >
                <Icon name="x" />
              </button>
            )}
          </div>
        ))}
      </div>
      <div className="terminal-toolbar">
        {newest ? (
          <button type="button" className="terminal-open" title={`Open ${newest} in the Browser`} aria-label={`Open ${shortUrl(newest)} in the Browser`} onClick={() => openLocal(shellProject, newest)}>
            <Icon name="globe" /> <span>{shortUrl(newest)}</span>
          </button>
        ) : null}
        {(() => {
          const statusText =
            status.kind === 'running'
              ? `Running ${status.shell} (pid ${status.pid})`
              : status.kind === 'exited'
                ? `Exited${status.code == null ? '' : ` with code ${status.code}`}`
                : 'No terminal running.';
          // The toolbar can cut this short in a narrow pane; the tooltip keeps the full line.
          return (
            <span role="status" className="terminal-status" title={statusText} data-pid={status.kind === 'running' ? status.pid : undefined}>
              {statusText}
            </span>
          );
        })()}
        {status.kind === 'running' && (
          <button type="button" className="icon-btn ghost" aria-label="Kill terminal" title="Kill terminal" onClick={() => void ctls.current.get(active.key)?.kill()}><Icon name="square" /></button>
        )}
        <button type="button" className="icon-btn ghost" aria-label="New terminal" title="New terminal" onClick={newTerminal}><Icon name="plus" /></button>
      </div>
    </>;
  return (
    <div className="terminal-pane">
      {headSlot ? createPortal(header, headSlot) : header}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {tabs.map((t) => (
        <TerminalView
          key={t.key}
          api={api}
          active={t.key === active.key}
          ctl={ctlFor(t.key)}
          onStatus={(s) => setStatus(t.key, s)}
          onError={setError}
        />
      ))}
    </div>
  );
}
