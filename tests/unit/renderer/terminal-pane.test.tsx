// @vitest-environment jsdom
// TerminalPane: renders, forwards typed input to terminal:write, forwards size changes to terminal:resize.
// xterm needs a real canvas/layout engine, so it is replaced by a small fake that exposes its onData callback.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrbyteBridge } from '../../../src/shared/ipc/api';
import { MAX_TERMINAL_INPUT } from '../../../src/shared/schemas/terminal';

const h = vi.hoisted(() => ({
  onData: null as null | ((d: string) => void),
  resizeCbs: [] as Array<() => void>,
  fit: vi.fn(),
}));

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 100;
    rows = 30;
    options: Record<string, unknown> = {};
    loadAddon() {}
    registerLinkProvider() {
      return { dispose() {} };
    }
    attachCustomKeyEventHandler() {}
    clear() {}
    clearSelection() {}
    select() {}
    scrollToLine() {}
    buffer = { active: { length: 0, getLine: () => undefined } };
    open() {}
    focus() {}
    reset() {}
    write() {}
    dispose() {}
    onData(cb: (d: string) => void) {
      h.onData = cb;
      return { dispose() {} };
    }
  },
}));
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit = h.fit;
  },
}));
vi.mock('@xterm/xterm/css/xterm.css', () => ({}));

import { TerminalPane } from '../../../src/renderer/src/TerminalPane';

const ok = <T,>(data: T) => Promise.resolve({ ok: true as const, data });

function fakeApi() {
  const terminal = {
    create: vi.fn(() => ok({ id: 7, pid: 4242, shell: 'pwsh' })),
    write: vi.fn(() => ok({})),
    resize: vi.fn(() => ok({})),
    kill: vi.fn(() => ok({ survivors: 0 })),
  };
  const handlers = new Map<string, (e: unknown) => void>();
  const events = { on: vi.fn((name: string, cb: (e: unknown) => void) => (handlers.set(name, cb), () => handlers.delete(name))) };
  return { api: { terminal, events } as unknown as OrbyteBridge, terminal, handlers };
}

beforeEach(() => {
  h.onData = null;
  h.resizeCbs = [];
  h.fit.mockReset();
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
    constructor(cb: () => void) {
      h.resizeCbs.push(cb);
    }
    observe() {}
    disconnect() {}
    unobserve() {}
  };
});
afterEach(cleanup);

async function startShell() {
  const f = fakeApi();
  render(<TerminalPane api={f.api} />);
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'New terminal' })));
  await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Running pwsh (pid 4242)'));
  return f;
}

describe('TerminalPane', () => {
  it('renders an idle terminal with a tab, toolbar and host, and starts no shell by itself', () => {
    const { api, terminal } = fakeApi();
    render(<TerminalPane api={api} />);
    expect(screen.getByRole('tablist', { name: 'Terminals' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Terminal 1' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('status').textContent).toBe('No terminal running.');
    expect(screen.getByTestId('terminal-host')).toBeTruthy();
    expect(terminal.create).not.toHaveBeenCalled();
  });

  it('creates a session with the xterm size when New terminal is pressed', async () => {
    const { terminal } = await startShell();
    expect(terminal.create).toHaveBeenCalledWith({ cols: 100, rows: 30 });
    expect(screen.getByRole('button', { name: 'Kill terminal' })).toBeTruthy();
  });

  it('shows the error and stays idle when the shell cannot be started', async () => {
    const { api, terminal } = fakeApi();
    terminal.create.mockImplementationOnce(() => Promise.resolve({ ok: false as const, code: 'INTERNAL', message: 'no shell' }) as never);
    render(<TerminalPane api={api} />);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'New terminal' })));
    expect((await screen.findByRole('alert')).textContent).toBe('no shell');
    expect(screen.getByRole('status').textContent).toBe('No terminal running.');
  });

  it('forwards typed input to terminal:write with the session id', async () => {
    const { terminal } = await startShell();
    act(() => h.onData!('ls\r'));
    expect(terminal.write).toHaveBeenCalledWith({ id: 7, data: 'ls\r' });
  });

  it('splits input longer than MAX_TERMINAL_INPUT into several writes', async () => {
    const { terminal } = await startShell();
    const big = 'a'.repeat(MAX_TERMINAL_INPUT + 5);
    act(() => h.onData!(big));
    // The second piece goes out once the first is done, so they can't arrive swapped.
    expect(terminal.write).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(terminal.write).toHaveBeenCalledTimes(2));
    expect(terminal.write).toHaveBeenNthCalledWith(1, { id: 7, data: 'a'.repeat(MAX_TERMINAL_INPUT) });
    expect(terminal.write).toHaveBeenNthCalledWith(2, { id: 7, data: 'aaaaa' });
  });

  it('does not write input before a session exists', () => {
    const { api, terminal } = fakeApi();
    render(<TerminalPane api={api} />);
    act(() => h.onData!('x'));
    expect(terminal.write).not.toHaveBeenCalled();
  });

  it('offers a start button, and Enter starts a shell too', async () => {
    const { api, terminal } = fakeApi();
    render(<TerminalPane api={api} />);
    expect(screen.getByRole('button', { name: 'Start terminal' })).toBeTruthy();
    act(() => h.onData!('\r'));
    act(() => h.onData!('ls\r')); // typed before the shell is ready
    await waitFor(() => expect(terminal.write).toHaveBeenCalledWith({ id: 7, data: 'ls\r' }));
    expect(terminal.create).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Start terminal' })).toBeNull();
  });

  it('offers to start again when the shell ends', async () => {
    const { handlers } = await startShell();
    act(() => handlers.get('terminal:exit')!({ id: 7, exitCode: 0 }));
    expect(screen.getByRole('button', { name: 'Start again' })).toBeTruthy();
  });

  it('calls terminal:resize with the session id and clamped size when the host resizes', async () => {
    const { terminal } = await startShell();
    h.fit.mockClear();
    act(() => h.resizeCbs.forEach((cb) => cb()));
    expect(h.fit).toHaveBeenCalled();
    expect(terminal.resize).toHaveBeenCalledWith({ id: 7, cols: 100, rows: 30 });
  });

  it('does not resize before a session exists', () => {
    const { api, terminal } = fakeApi();
    render(<TerminalPane api={api} />);
    act(() => h.resizeCbs.forEach((cb) => cb()));
    expect(terminal.resize).not.toHaveBeenCalled();
  });

  it('marks the tab exited when terminal:exit arrives for its session', async () => {
    const { handlers } = await startShell();
    act(() => handlers.get('terminal:exit')!({ id: 7, exitCode: 3 }));
    expect(screen.getByRole('status').textContent).toBe('Exited with code 3');
    expect(screen.getByRole('tab', { name: 'Terminal 1 (exited)' })).toBeTruthy();
  });
});
