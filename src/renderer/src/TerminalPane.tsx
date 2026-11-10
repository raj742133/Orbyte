import { FitAddon } from '@xterm/addon-fit';
import { Button } from '@astryxdesign/core/Button';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { useEffect, useRef, useState } from 'react';
import { MAX_TERMINAL_INPUT } from '../../shared/schemas/terminal';
import type { OrbyteBridge } from '../../shared/ipc/api';
import { SIGN_IN_EVENT, signInRequest } from './AssistantPane';
import { Icon } from './icons';

/** xterm colours from the theme tokens, so the terminal follows dark/light like the rest of the shell. */
function xtermTheme() {
  const css = getComputedStyle(document.documentElement);
  const v = (n: string) => css.getPropertyValue(n).trim() || undefined;
  return { background: '#00000000', foreground: v('--text-primary'), cursor: v('--text-primary'), selectionBackground: v('--border-strong') };
}

type Status =
  | { kind: 'idle' }
  | { kind: 'running'; id: number; pid: number; shell: string }
  | { kind: 'exited'; code: number | null };

/** One PTY session at a time. Output arrives only through the 'terminal:data' / 'terminal:exit' events. */
export function TerminalPane({ api }: { api: OrbyteBridge }) {
  const host = useRef<HTMLDivElement>(null);
  const term = useRef<Terminal | null>(null);
  const fit = useRef<FitAddon | null>(null);
  const idRef = useRef<number | null>(null);
  const [status, setStatus] = useState<Status>({ kind: 'idle' });
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const t = new Terminal({
      convertEol: false,
      cursorBlink: true,
      fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--font-mono').trim() || undefined,
      scrollback: 5000,
      allowTransparency: true,
      theme: xtermTheme(),
    });
    const themeObserver = new MutationObserver(() => (t.options.theme = xtermTheme()));
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    const f = new FitAddon();
    t.loadAddon(f);
    t.open(host.current!);
    term.current = t;
    fit.current = f;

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
      setStatus({ kind: 'exited', code: e.exitCode });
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
      offData();
      offExit();
      if (idRef.current != null) void api.terminal.kill({ id: idRef.current });
      idRef.current = null;
      t.dispose();
    };
  }, [api]);

  // The Assistant's Sign in button: run the fixed command `agy` (no arguments, nothing from the page) in a terminal.
  const signIn = useRef<() => void>(() => undefined);
  signIn.current = () => {
    void (async () => {
      if (idRef.current == null) await start();
      const id = idRef.current;
      if (id != null) void api.terminal.write({ id, data: 'agy' + String.fromCharCode(13) });
    })();
  };
  useEffect(() => {
    const run = () => {
      if (!signInRequest.pending) return;
      signInRequest.pending = false;
      signIn.current();
    };
    window.addEventListener(SIGN_IN_EVENT, run);
    run(); // the request may have been made before this panel was mounted
    return () => window.removeEventListener(SIGN_IN_EVENT, run);
  }, []);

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
      setError(r.message || 'The terminal could not be started.');
      return;
    }
    setError(null);
    idRef.current = r.data.id;
    setStatus({ kind: 'running', id: r.data.id, pid: r.data.pid, shell: r.data.shell });
    t.focus();
  }

  async function kill() {
    const id = idRef.current;
    if (id == null) return;
    const r = await api.terminal.kill({ id });
    if (!r.ok) setError(r.message || 'The terminal could not be stopped.');
    else if (r.data.survivors > 0) setError(`${r.data.survivors} child process(es) survived termination.`);
  }

  return (
    <div className="terminal-pane">
      <div className="terminal-toolbar">
        <span role="status" className="terminal-status" data-pid={status.kind === 'running' ? status.pid : undefined}>
          {status.kind === 'running'
            ? `Running ${status.shell} (pid ${status.pid})`
            : status.kind === 'exited'
              ? `Exited${status.code == null ? '' : ` with code ${status.code}`}`
              : 'No terminal running.'}
        </span>
        {status.kind === 'running' ? (
          <Button variant="ghost" label="Kill terminal" icon={<Icon name="square" />} onClick={() => void kill()} />
        ) : (
          <Button variant="ghost" label="New terminal" icon={<Icon name="plus" />} onClick={() => void start()} />
        )}
      </div>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <div ref={host} className="terminal-host" data-testid="terminal-host" data-idle={status.kind === 'running' ? undefined : 'true'} />
    </div>
  );
}
