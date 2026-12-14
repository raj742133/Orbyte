// Process execution and cleanup (SECURITY R5, R6, P2-6). shell:false, absolute executables, timeouts, output caps.
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';

const SYSTEM32 = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32');
export const TASKKILL = join(SYSTEM32, 'taskkill.exe');
export const POWERSHELL = join(SYSTEM32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
}

export interface RunOptions {
  cwd?: string;
  timeoutMs?: number;
  maxBuffer?: number;
  env?: NodeJS.ProcessEnv;
  /** Aborting kills the whole tree; the result then has no exit code. */
  signal?: AbortSignal;
}

/** Run an absolute executable with an argv array. Never a shell. Never throws on a non-zero exit. */
export function run(file: string, args: readonly string[], opts: RunOptions = {}): Promise<RunResult> {
  if (!isAbsolute(file)) return Promise.reject(new Error('run(): executable must be an absolute path'));
  return new Promise((resolve, reject) => {
    let timedOutByUs = false;
    let timer: NodeJS.Timeout | undefined;
    const child = execFile(
      file,
      args,
      {
        cwd: opts.cwd,
        env: opts.env,
        shell: false,
        windowsHide: true,
        maxBuffer: opts.maxBuffer ?? 10 * 1024 * 1024,
        encoding: 'utf8',
      },
      (err, stdout, stderr) => {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        const e = err as (NodeJS.ErrnoException & { killed?: boolean; code?: number | string }) | null;
        if (e && typeof e.code === 'string' && e.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return reject(e);
        resolve({
          code: e ? (typeof e.code === 'number' ? e.code : null) : 0,
          stdout,
          stderr,
          timedOut: timedOutByUs,
          truncated: e?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
        });
      },
    );
    child.stdin?.end();
    const onAbort = () => {
      if (child.pid) void killTree(child.pid).catch(() => undefined);
    };
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener('abort', onAbort, { once: true });
    // A timeout must end the whole tree (a hung `npm run x` leaves grandchildren holding the pipes open, so the
    // callback would never fire).
    timer = setTimeout(() => {
      timedOutByUs = true;
      if (child.pid) void killTree(child.pid).catch(() => undefined);
    }, opts.timeoutMs ?? 15_000);
  });
}

export interface StreamOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Written to the child's stdin, then closed. Without it stdin is ignored. */
  input?: string;
  /** Total stdout cap; exceeding it kills the process and sets `truncated`. */
  maxBytes?: number;
  /** Called once per complete stdout line. Must not throw. */
  onLine: (line: string) => void;
}
export interface StreamResult {
  code: number | null;
  timedOut: boolean;
  cancelled: boolean;
  truncated: boolean;
  /** Last 4 KB of stderr, for error messages only. Callers must redact before showing or storing it. */
  stderrTail: string;
  /** Processes still alive after the kill sweep (empty when the tree is confirmed dead). */
  survivors: number[];
}

/** Spawn an absolute executable (shell:false), stream stdout by line, and kill the whole tree on abort or timeout. */
export function spawnStream(file: string, args: readonly string[], opts: StreamOptions): Promise<StreamResult> {
  if (!isAbsolute(file)) return Promise.reject(new Error('spawnStream(): executable must be an absolute path'));
  return new Promise((resolve, reject) => {
    const result = (o: Partial<StreamResult>): StreamResult => ({ code: null, timedOut: false, cancelled: false, truncated: false, stderrTail: '', survivors: [], ...o });
    if (opts.signal?.aborted) return resolve(result({ cancelled: true }));
    const child = spawn(file, args, { cwd: opts.cwd, env: opts.env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.on('error', () => undefined);
    child.stdin.end(opts.input); // undefined closes stdin immediately, like 'ignore'
    const max = opts.maxBytes ?? 10 * 1024 * 1024;
    let timedOut = false;
    let cancelled = false;
    let truncated = false;
    let bytes = 0;
    let pending = '';
    let tail = '';
    let backstop: NodeJS.Timeout | undefined;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (pending.trim() && !truncated) opts.onLine(pending.trim());
      const out = result({ code, timedOut, cancelled, truncated, stderrTail: tail });
      // Report only once the kill sweep has finished, so a cancelled run means the tree is really gone.
      if (killing) void killing.then((s) => resolve({ ...out, survivors: s }));
      else resolve(out);
    };
    let settled = false;
    let killing: Promise<number[]> | undefined;
    const stop = () => {
      if (child.pid) killing ??= killTree(child.pid).catch(() => [] as number[]);
      // Hard backstop: if the pipes never close (a survivor holds them), settle anyway instead of hanging the run.
      backstop ??= setTimeout(() => finish(null), 10_000);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, opts.timeoutMs);
    const onAbort = () => {
      cancelled = true;
      stop();
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(backstop);
      opts.signal?.removeEventListener('abort', onAbort);
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > max) {
        if (!truncated) {
          truncated = true;
          child.stdout.destroy(); // stop reading at once; a child that keeps writing gets EPIPE
          stop();
        }
        return;
      }
      pending += chunk;
      let i: number;
      while ((i = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, i).replace(/\r$/, '');
        pending = pending.slice(i + 1);
        if (line) opts.onLine(line);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c: string) => {
      tail = (tail + c).slice(-4096);
    });
    child.once('error', (e) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(e);
    });
    child.once('close', (code) => finish(code));
  });
}

/** Find an executable on PATH (Windows: PATHEXT). Returns an absolute path or null. Ignores the cwd (no planting). */
export function which(name: string, pathEnv = process.env['PATH'] ?? ''): string | null {
  const exts = process.platform === 'win32' ? (process.env['PATHEXT'] ?? '.EXE;.CMD;.BAT').split(';') : [''];
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    for (const ext of process.platform === 'win32' ? ['.exe', ...exts.filter((e) => e.toLowerCase() !== '.exe')] : exts) {
      const p = join(dir, name + ext.toLowerCase());
      if (existsSync(p)) return p;
    }
  }
  return null;
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** pid → parent pid for every process, from one CIM query. */
export async function processTable(): Promise<Map<number, number>> {
  return tableFromRows(await processRows());
}

/** pid -> { parent pid, creation time (Windows file time, 0 when unknown) } from one CIM query. */
export async function processRows(): Promise<Map<number, ProcessRow>> {
  const res = await run(POWERSHELL, [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $(if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() } else { 0 })" }',
  ]);
  return parseProcessRows(res.stdout);
}

/**
 * "pid ppid created" lines to pid -> parent. Windows keeps a process's ParentProcessId after the parent exits, and that
 * id can be reused by an unrelated, newer process: a link whose "parent" started after the child is stale and dropped
 * (the child then maps to itself, i.e. no parent). Without this, killTree treated long-running system processes as
 * children of a test's short-lived process that happened to reuse their parent's old id.
 */
export interface ProcessRow {
  ppid: number;
  created: number;
}
export function parseProcessRows(stdout: string): Map<number, ProcessRow> {
  const rows = new Map<number, ProcessRow>();
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^(\d+) (\d+)(?: (\d+))?$/.exec(line.trim());
    if (m) rows.set(Number(m[1]), { ppid: Number(m[2]), created: Number(m[3] ?? 0) });
  }
  return rows;
}
export function parseProcessTable(stdout: string): Map<number, number> {
  return tableFromRows(parseProcessRows(stdout));
}
function tableFromRows(rows: Map<number, ProcessRow>): Map<number, number> {
  const table = new Map<number, number>();
  for (const [pid, r] of rows) {
    const parent = rows.get(r.ppid);
    const stale = !!parent && parent.created > 0 && r.created > 0 && parent.created > r.created;
    table.set(pid, stale ? pid : r.ppid);
  }
  return table;
}

/** All descendants of pid (not including pid). */
export function descendants(pid: number, table: Map<number, number>): number[] {
  const children = new Map<number, number[]>();
  for (const [c, p] of table) if (c !== p) children.set(p, [...(children.get(p) ?? []), c]);
  const out: number[] = [];
  const queue = [pid];
  while (queue.length) for (const c of children.get(queue.shift()!) ?? []) if (!out.includes(c)) out.push(c), queue.push(c);
  return out;
}

/**
 * Kill pid and its whole tree, then verify (R6, P2-6). The descendant snapshot is taken first so processes that
 * re-parent when their parent dies are still killed. Returns PIDs still alive afterwards (to warn the user).
 * After the kill, the table is re-read: Windows keeps a dead parent's PID as ParentProcessId, so a process a target
 * started during the kill window (e.g. via `start`) is still found and killed, up to SWEEP_ROUNDS levels.
 * Residual risk: PID reuse between snapshot and kill, and a process that detached from a parent outside the
 * snapshot (it never pointed at a known PID).
 */
const SWEEP_ROUNDS = 8;
const SWEEP_QUIET_READS = 2;
export async function killTree(pid: number, extraSnapshot: readonly number[] = []): Promise<number[]> {
  // A read that failed or came back empty (PowerShell/CIM timing out on a loaded machine) is "unknown", never "no
  // children": counting it as a quiet read let the sweep stop early and leave orphans running.
  const read = () => processRows().then((r) => (r.size ? r : null)).catch(() => null);
  const firstRows = await read();
  const first = firstRows ? tableFromRows(firstRows) : null;
  const targets = new Set([pid, ...(first ? descendants(pid, first) : []), ...extraSnapshot]);
  // When each target started. Once a target is dead it is gone from the table, but older processes can still name its
  // (reused) pid as their parent; only processes that started after the target are its children.
  const born = new Map<number, number>();
  const note = (p: number, rows: Map<number, ProcessRow>) => born.has(p) || born.set(p, rows.get(p)?.created ?? 0);
  if (firstRows) targets.forEach((p) => note(p, firstRows));
  const hardKill = (p: number) => {
    if (!isAlive(p)) return;
    try {
      process.kill(p, 'SIGKILL');
    } catch {
      /* already gone */
    }
  };
  await run(TASKKILL, ['/PID', String(pid), '/T', '/F']).catch(() => undefined);
  targets.forEach(hardKill);
  let quiet = 0;
  for (let round = 0; round < SWEEP_ROUNDS; round++) {
    const rows = await read();
    if (!rows) {
      await new Promise((r) => setTimeout(r, 200));
      continue;
    }
    const now = tableFromRows(rows);
    const orphans = [...now].filter(([c, p]) => c !== p && targets.has(p) && !targets.has(c) && (rows.get(c)?.created ?? 0) >= (born.get(p) ?? 0)).map(([c]) => c);
    if (!orphans.length) {
      // A child created just before its parent died can be missing from a table read on a loaded machine: confirm with more reads.
      if (++quiet > SWEEP_QUIET_READS) break;
      await new Promise((r) => setTimeout(r, 100));
      continue;
    }
    quiet = 0;
    for (const c of orphans) for (const p of [c, ...descendants(c, now)]) targets.add(p), note(p, rows), hardKill(p);
  }
  const deadline = Date.now() + 2000;
  let alive = [...targets].filter(isAlive);
  while (alive.length && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
    alive = alive.filter(isAlive);
  }
  if (!alive.length) return alive;
  // A pid that is "alive" may already belong to a new process (Windows reuses pids quickly on a busy machine): only a
  // process with the start time the target had is a real survivor. Unknown start times count as survivors.
  const last = await read();
  return last ? alive.filter((p) => !last.has(p) || !born.get(p) || last.get(p)!.created === born.get(p)) : alive;
}

/**
 * Environment for child processes Orbyte starts on the user's behalf. An allow-list, not a deny-list: only what a
 * process needs to run and reach the network is passed on, so ambient secrets (cloud keys, tokens, Orbyte/Electron
 * control variables, NODE_OPTIONS) never leak into a CLI or a project script. `extra` adds provider-specific names.
 */
const BASE_ENV_ALLOW = [
  /^(PATH|PATHEXT|COMSPEC|SYSTEMROOT|SYSTEMDRIVE|WINDIR|TEMP|TMP|TMPDIR|HOME|HOMEDRIVE|HOMEPATH|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES|PROGRAMFILES\(X86\)|PROGRAMW6432|COMMONPROGRAMFILES|COMMONPROGRAMFILES\(X86\)|COMMONPROGRAMW6432|USERNAME|USERDOMAIN|COMPUTERNAME|OS|NUMBER_OF_PROCESSORS|PROCESSOR_[A-Z]+|SHELL|TERM|LANG|LANGUAGE|TZ|NO_COLOR|FORCE_COLOR|CI|NODE_ENV|PORT|HOST)$/i,
  /^LC_/i,
  /^XDG_/i,
  /^(HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|REQUESTS_CA_BUNDLE)$/i,
  /^npm_config_(registry|cache|prefix|userconfig|globalconfig|proxy|https_proxy|noproxy)$/i,
];

export function allowListEnv(src: NodeJS.ProcessEnv, extra: readonly RegExp[] = []): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(src)) {
    if (v === undefined) continue;
    if (BASE_ENV_ALLOW.some((r) => r.test(k)) || extra.some((r) => r.test(k))) out[k] = v;
  }
  return out;
}
