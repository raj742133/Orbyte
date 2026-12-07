import { FitAddon } from '@xterm/addon-fit';
import { useIsActive, useProjectId } from './project-api';
import { findPaths, OPEN_PATH_EVENT, type OpenPathDetail } from './term-links';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { createPortal } from 'react-dom';
import { useCallback, useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react';
import { MAX_TERMINAL_INPUT } from '../../shared/schemas/terminal';
import type { OrbyteBridge } from '../../shared/ipc/api';
import { SIGN_IN_EVENT, signInRequest } from './AssistantPane';
import { Icon } from './icons';

/** xterm colours from the theme tokens, so the terminal follows dark/light like the rest of the shell. */
function xtermTheme() {
  const css = getComputedStyle(document.documentElement);
  const v = (n: string) => css.getPropertyValue(n).trim() || undefined;
  return {
    background: v('--surface-0'),
    foreground: v('--text-primary'),
    cursor: v('--accent-solid'),
    cursorAccent: v('--surface-0'),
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
  const [idle, setIdle] = useState(true);
  const report = useRef(onStatus);
  report.current = onStatus;
  const projectId = useProjectId();

  useEffect(() => {
    const t = new Terminal({
      convertEol: false,
      cursorBlink: true,
      fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--font-mono').trim() || undefined,
      scrollback: 5000,
      theme: xtermTheme(),
    });
    const themeObserver = new MutationObserver(() => (t.options.theme = xtermTheme()));
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    const f = new FitAddon();
    t.loadAddon(f);
    t.open(host.current!);
    term.current = t;
    fit.current = f;
    // Ctrl/Cmd+click a file path in the output to open it in the editor (at its line when one is given).
    const links = t.registerLinkProvider({
      provideLinks(y, done) {
        const text = t.buffer.active.getLine(y - 1)?.translateToString(true) ?? '';
        const hits = findPaths(text);
        done(hits.length ? hits.map((h) => ({
          range: { start: { x: h.start + 1, y }, end: { x: h.end, y } },
          text: text.slice(h.start, h.end),
          decorations: { underline: true, pointerCursor: true },
          activate: (e: MouseEvent) => {
            if (!(e.ctrlKey || e.metaKey)) return;
            const detail: OpenPathDetail = { projectId, path: h.path, ...(h.line ? { line: h.line } : {}) };
            window.dispatchEvent(new CustomEvent(OPEN_PATH_EVENT, { detail }));
          },
        })) : undefined);
      },
    });

    const input = t.onData((data) => {
      const id = idRef.current;
      if (id == null) return;
      for (let i = 0; i < data.length; i += MAX_TERMINAL_INPUT) {
        void api.terminal.write({ id, data: data.slice(i, i + MAX_TERMINAL_INPUT) });
      }
    });
    const offData = api.events.on('terminal:data', (e) => {
      if (e.id === idRef.current) t.write(e.data);
    });
    const offExit = api.events.on('terminal:exit', (e) => {
      if (e.id !== idRef.current) return;
      idRef.current = null;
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
      offData();
      offExit();
      if (idRef.current != null) void api.terminal.kill({ id: idRef.current });
      idRef.current = null;
      t.dispose();
    };
  }, [api]);

  async function start() {
    const t = term.current!;
    try {
      fit.current?.fit();
    } catch {
      /* keep defaults */
    }
    t.reset();
    const r = await api.terminal.create({ cols: Math.max(2, t.cols), rows: Math.max(1, t.rows) });
    if (!r.ok) {
      onError(r.message || 'The terminal could not be started.');
      return;
    }
    onError(null);
    idRef.current = r.data.id;
    setIdle(false);
    report.current({ kind: 'running', id: r.data.id, pid: r.data.pid, shell: r.data.shell });
    t.focus();
  }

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
      if (id != null) void api.terminal.write({ id, data: cmd + String.fromCharCode(13) });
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
    <div
      ref={host}
      className="terminal-host"
      data-testid="terminal-host"
      data-idle={idle ? 'true' : undefined}
      hidden={!active}
    />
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
        <span role="status" className="terminal-status" data-pid={status.kind === 'running' ? status.pid : undefined}>
          {status.kind === 'running'
            ? `Running ${status.shell} (pid ${status.pid})`
            : status.kind === 'exited'
              ? `Exited${status.code == null ? '' : ` with code ${status.code}`}`
              : 'No terminal running.'}
        </span>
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
