// Integrated terminal: ConPTY-backed PowerShell sessions owned by main (R6, R7).
// Electron-free: index.ts supplies the event sink; tests use the real node-pty under Node.
// Output is redacted before it leaves main and coalesced into ~16 ms batches.
// A tail that may be the start of a secret is held back (Redactor.holdback) until more output arrives or
// HOLD_MS of quiet passes; a prefix of a registered secret is kept until more output or exit, so any gap is safe.
// Residual risk: an unregistered, pattern-shaped token whose halves arrive more than HOLD_MS apart.
import { createRequire } from 'node:module';
import type { IPty } from 'node-pty';
import type { TerminalDataEvent, TerminalExitEvent, TerminalInfo, TerminalKillResult } from '../shared/schemas/terminal';
import { AppError } from './errors';
import type { Handlers } from './ipc/router';
import { descendants, killTree as realKillTree, POWERSHELL, processTable } from './process';
import type { Redactor } from './redact';

export const MAX_TERMINALS = 8;

/** IPC handlers for the terminal channels; shared by index.ts and the tests. */
export function terminalHandlers(t: TerminalManager) {
  return {
    'terminal:create': ({ cols, rows }: { cols: number; rows: number }) => t.create(cols, rows),
    'terminal:write': ({ id, data }: { id: number; data: string }) => (t.write(id, data), null),
    'terminal:resize': ({ id, cols, rows }: { id: number; cols: number; rows: number }) => (t.resize(id, cols, rows), null),
    'terminal:kill': ({ id }: { id: number }) => t.kill(id),
  } satisfies Partial<Handlers>;
}
const FLUSH_MS = 16;
/** How long a held-back tail waits for the rest of a possible secret before it is released. */
const HOLD_MS = 30;
const KILL_GRACE_MS = 3000;
/** A batch never exceeds this; a flood is split rather than buffered without bound. */
const MAX_BATCH = 256 * 1024;

export interface TerminalSink {
  data(e: TerminalDataEvent): void;
  exit(e: TerminalExitEvent): void;
}

export interface SpawnOptions {
  cols: number;
  rows: number;
  cwd: string;
  env: Record<string, string>;
}
export type SpawnPty = (file: string, args: string[], opts: SpawnOptions) => IPty;

export interface TerminalManagerOptions {
  sink: TerminalSink;
  redactor: Redactor;
  /** Workspace root; null means no folder is open and terminals are refused. */
  cwd: () => string | null;
  spawn?: SpawnPty;
  shell?: string;
  killTree?: (pid: number, snapshot: readonly number[]) => Promise<number[]>;
  /** Terminal ids must be unique across projects because data events carry only the id. Defaults to a per-manager counter. */
  nextId?: () => number;
  /** App-wide cap across projects. Returning false refuses a new terminal (interactive shells are not queued). */
  canCreate?: () => boolean;
  /** Extra variables for a new shell (the Claude Code IDE bridge port). Read at each create. */
  extraEnv?: () => Record<string, string>;
}

export interface TerminalManager {
  create(cols: number, rows: number): TerminalInfo;
  write(id: number, data: string): void;
  resize(id: number, cols: number, rows: number): void;
  kill(id: number): Promise<TerminalKillResult>;
  killAll(): Promise<void>;
  readonly count: number;
}

/** node-pty is loaded lazily so a missing native binary fails one channel, not app startup. */
export const nodePtySpawn: SpawnPty = (file, args, o) => {
  const pty = createRequire(import.meta.url)('node-pty') as typeof import('node-pty');
  return pty.spawn(file, args, { name: 'xterm-256color', cols: o.cols, rows: o.rows, cwd: o.cwd, env: o.env, useConpty: true });
};

/** The child gets the user's environment minus Electron/Orbyte control variables. */
export function terminalEnv(src: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(src)) {
    // CLAUDE_CODE_SSE_PORT inherited from the shell that started Orbyte would point `claude` at another IDE; Orbyte
    // sets its own (extraEnv) only while its bridge runs.
    if (v === undefined || /^(ELECTRON_|ORBYTE_|NODE_OPTIONS$|VITE_|CLAUDE_CODE_SSE_PORT$)/i.test(k)) continue;
    out[k] = v;
  }
  out['TERM_PROGRAM'] = 'Orbyte';
  return out;
}

interface Session {
  pty: IPty;
  buf: string;
  timer: NodeJS.Timeout | null;
  /** True while `timer` is the HOLD_MS release timer rather than a batch timer. */
  holding: boolean;
  exited: boolean;
}

export function createTerminalManager(o: TerminalManagerOptions): TerminalManager {
  const spawn = o.spawn ?? nodePtySpawn;
  const shell = o.shell ?? POWERSHELL;
  const kill = o.killTree ?? realKillTree;
  const sessions = new Map<number, Session>();
  let counter = 1;
  const nextId = o.nextId ?? (() => counter++);
  const killing = new Map<number, Promise<TerminalKillResult>>();
  let killChain: Promise<void> = Promise.resolve();

  async function killOne(id: number): Promise<TerminalKillResult> {
    const s = sessions.get(id);
    if (!s) return { killed: false, survivors: 0 };
    // Snapshot first: once the shell dies its children re-parent and drop out of the tree.
    const pid = s.pty.pid;
    const snapshot = descendants(pid, await processTable().catch(() => new Map<number, number>()));
    // node-pty's own kill lists and ends the console's processes; let it finish before the forced sweep.
    const exited = new Promise<void>((r) => {
      if (s.exited) return r();
      const d = s.pty.onExit(() => (d.dispose(), r()));
      setTimeout(r, KILL_GRACE_MS);
    });
    try {
      s.pty.kill();
    } catch {
      /* already gone */
    }
    await exited;
    // node-pty can fail to report an exit after a forced kill (AttachConsole race); tell the renderer once.
    if (!s.exited) {
      s.exited = true;
      o.sink.exit({ id, exitCode: null });
    }
    const survivors = await kill(pid, snapshot);
    flush(id, s, 'all');
    sessions.delete(id);
    return { killed: true, survivors: survivors.length };
  }

  const get = (id: number) => {
    const s = sessions.get(id);
    if (!s) throw new AppError('NOT_FOUND', 'No such terminal');
    return s;
  };
  /**
   * 'all' emits everything (exit, kill). 'normal' keeps back anything that may start a secret. 'expire' (the hold
   * timer) releases what may start a pattern-shaped token, but still keeps a prefix of a registered secret, whose
   * exact value is known, until more output arrives: otherwise a gap longer than HOLD_MS would split it.
   */
  const flush = (id: number, s: Session, mode: 'normal' | 'expire' | 'all') => {
    if (s.timer) clearTimeout(s.timer);
    s.timer = null;
    s.holding = false;
    if (!s.buf) return;
    const held = mode === 'all' ? 0 : mode === 'expire' ? o.redactor.pinned(s.buf) : o.redactor.holdback(s.buf);
    const cut = s.buf.length - held;
    const out = s.buf.slice(0, cut);
    s.buf = s.buf.slice(cut);
    if (out) o.sink.data({ id, data: o.redactor.redact(out) });
    if (s.buf && mode === 'normal') {
      s.holding = true;
      s.timer = setTimeout(() => flush(id, s, 'expire'), HOLD_MS);
    }
  };

  return {
    get count() {
      return sessions.size;
    },
    create(cols, rows) {
      const cwd = o.cwd();
      if (!cwd) throw new AppError('NO_WORKSPACE', 'Open a folder before starting a terminal');
      if (sessions.size >= MAX_TERMINALS) throw new AppError('BUSY', `At most ${MAX_TERMINALS} terminals`);
      if (o.canCreate && !o.canCreate()) throw new AppError('BUSY', 'Too many terminals are open across projects. Close one first.');
      let pty: IPty;
      try {
        pty = spawn(shell, ['-NoLogo'], { cols, rows, cwd, env: { ...terminalEnv(), ...(o.extraEnv?.() ?? {}) } });
      } catch {
        throw new AppError('INTERNAL', 'The terminal could not be started');
      }
      const id = nextId();
      const s: Session = { pty, buf: '', timer: null, holding: false, exited: false };
      sessions.set(id, s);
      pty.onData((chunk) => {
        s.buf += chunk;
        if (s.buf.length >= MAX_BATCH) flush(id, s, 'normal');
        else if (!s.timer || s.holding) {
          if (s.timer) clearTimeout(s.timer);
          s.holding = false;
          s.timer = setTimeout(() => flush(id, s, 'normal'), FLUSH_MS);
        }
      });
      pty.onExit(({ exitCode }) => {
        s.exited = true;
        flush(id, s, 'all');
        sessions.delete(id);
        o.sink.exit({ id, exitCode: Number.isInteger(exitCode) ? exitCode : null });
      });
      return { id, pid: pty.pid, shell: 'powershell' };
    },
    write(id, data) {
      const s = get(id);
      if (!s.exited) s.pty.write(data);
    },
    resize(id, cols, rows) {
      const s = get(id);
      if (!s.exited) s.pty.resize(cols, rows);
    },
    kill(id: number): Promise<TerminalKillResult> {
      // A tab close and the pane's unmount both ask; share one kill, and run kills one at a time because
      // node-pty's Windows AttachConsole is process-wide and concurrent kills leave a session unreported.
      const running = killing.get(id);
      if (running) return running;
      const p = killChain.then(() => killOne(id));
      killChain = p.then(() => undefined, () => undefined);
      killing.set(id, p);
      void p.finally(() => killing.delete(id));
      return p;
    },
    async killAll() {
      await Promise.all([...sessions.keys()].map((id) => this.kill(id)));
    },
  };
}
