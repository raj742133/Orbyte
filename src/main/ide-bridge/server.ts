// Claude Code IDE bridge: a loopback WebSocket MCP server that `claude` in Orbyte's terminal connects to, so edits the
// CLI proposes are reviewed in Orbyte's editor and the CLI sees the open file and selection. Electron-free (tests run
// it under Node); index.ts supplies the project lookup and the renderer events.
//
// Security (SECURITY R-series; the WebSocket is a local attack surface):
// - binds 127.0.0.1 only, random port, random 32-byte token stored only in our own lock file (mode 0600);
// - the upgrade is refused unless the token header matches exactly (constant time), the "mcp" subprotocol is offered,
//   the Host header names this loopback port, and no Origin header is present (browsers always send one);
// - message size is capped, binary frames and batches are refused, every message and tool argument is Zod-validated;
// - openDiff paths must resolve inside an open workspace (workspace policy, write rules) or the call fails;
// - Orbyte writes nothing on Accept: it hands the accepted text back and the CLI writes through its own tools.
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { pathToFileURL } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { applyBlocks, countBlocks } from '../../shared/diff-blocks';
import type { IdeDiffEvent, IdeDiffInfo, IdeStatus } from '../../shared/schemas/ide';
import type { ApprovalPreview } from '../../shared/schemas/agent';
import { AppError } from '../errors';
import { makeDiff } from '../patch/engine';
import { IDE_NAME, lockPath, readLedger, removeLockFile, removeLockFileSync, sweepStaleLocks, writeLedger, writeLockFile, type LockStamp } from './lock-file';
import {
  CloseTabArgs,
  DiagnosticsArgs,
  EmptyArgs,
  InitializeParams,
  JSONRPC,
  MAX_MESSAGE_BYTES,
  negotiateVersion,
  OpenDiffArgs,
  PermissionModeArgs,
  RPC_INTERNAL,
  RPC_INVALID_PARAMS,
  RPC_INVALID_REQUEST,
  RPC_METHOD_NOT_FOUND,
  RPC_PARSE_ERROR,
  RpcIncoming,
  text,
  ToolCallParams,
  TOOLS,
  type AtMentionedParams,
  type RpcId,
  type SelectionChangedParams,
} from './protocol';

export const AUTH_HEADER = 'x-claude-code-ide-authorization';
export const SUBPROTOCOL = 'mcp';
export const MAX_CLIENTS = 4;
export const MAX_PENDING_DIFFS = 32;

/** Where an absolute path from the CLI lives in Orbyte. Throws (AppError) when it is not inside an open workspace. */
export interface Located {
  projectId: string;
  /** Workspace-relative, '/'-separated. */
  path: string;
  /** Current text, or null when the file does not exist yet. */
  base: string | null;
}

export interface IdeBridgeOptions {
  lockDir: string;
  /** Orbyte-owned record of the lock files it wrote (userData). */
  ledgerFile: string;
  version: string;
  workspaceFolders: () => string[];
  locate: (absPath: string) => Promise<Located>;
  onDiff: (e: IdeDiffEvent) => void;
  onStatus: (s: IdeStatus) => void;
  log?: (msg: string) => void;
  /** Debug trace of protocol events (method names, header names; never header values or file text). */
  trace?: (msg: string) => void;
  /** How often the lock file's workspaceFolders are compared with the open projects (ms). */
  refreshMs?: number;
}

export interface IdeBridge {
  /** Starts the server and writes the lock file. Resolves to the port. Idempotent. */
  start(): Promise<number>;
  stop(): Promise<void>;
  status(): IdeStatus;
  /** Environment for an Orbyte terminal: selects this bridge for `claude` started there. Empty when not running. */
  terminalEnv(): Record<string, string>;
  /** Rewrites the lock file if the open workspaces changed. */
  refresh(): Promise<void>;
  selectionChanged(p: SelectionChangedParams): number;
  atMentioned(p: AtMentionedParams): number;
  pending(): IdeDiffInfo[];
  preview(id: string): ApprovalPreview;
  decide(id: string, decision: 'accept' | 'reject', keep?: readonly number[]): void;
}

interface Client {
  ws: WebSocket;
  initialized: boolean;
  cliPid: number | null;
}

interface Diff {
  info: IdeDiffInfo;
  client: Client;
  rpcId: RpcId;
  base: string | null;
  proposed: string;
}

const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};
const header = (req: IncomingMessage, name: string): string | undefined => {
  const v = req.headers[name];
  return Array.isArray(v) ? v.join(',') : v;
};
const LOOPBACK = new Set(['127.0.0.1', '::ffff:127.0.0.1']);

/** Upgrade check, exported for tests. Returns null when allowed, else the HTTP status to refuse with. */
export function checkUpgrade(req: IncomingMessage, token: string, port: number): number | null {
  if (!LOOPBACK.has(req.socket.remoteAddress ?? '')) return 403;
  if (req.headers.origin !== undefined) return 403;
  const host = (header(req, 'host') ?? '').toLowerCase();
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return 403;
  const offered = (header(req, 'sec-websocket-protocol') ?? '').split(',').map((s) => s.trim());
  if (!offered.includes(SUBPROTOCOL)) return 400;
  const auth = header(req, AUTH_HEADER);
  if (!auth || !safeEqual(auth, token)) return 401;
  return null;
}

export function createIdeBridge(o: IdeBridgeOptions): IdeBridge {
  const log = o.log ?? (() => undefined);
  let wss: WebSocketServer | null = null;
  let port: number | null = null;
  let token = '';
  let stamp: LockStamp | null = null;
  let folders = '';
  let starting: Promise<number> | null = null;
  let refreshTimer: NodeJS.Timeout | null = null;
  let lastError: string | null = null;
  const clients = new Set<Client>();
  const diffs = new Map<string, Diff>();

  const status = (): IdeStatus => ({ enabled: true, port, clients: [...clients].filter((c) => c.initialized).length, error: lastError });
  const emitStatus = () => o.onStatus(status());
  const send = (c: Client, msg: unknown) => {
    if (c.ws.readyState === c.ws.OPEN) c.ws.send(JSON.stringify(msg));
  };
  const reply = (c: Client, id: RpcId, result: unknown) => send(c, { jsonrpc: JSONRPC, id, result });
  const fail = (c: Client, id: RpcId | null, code: number, message: string) => send(c, { jsonrpc: JSONRPC, id, error: { code, message: message.slice(0, 300) } });

  /** Answers a pending openDiff (once) and tells the renderer it is gone. */
  function finish(d: Diff, parts: string[]) {
    if (!diffs.delete(d.info.id)) return;
    reply(d.client, d.rpcId, text(...parts));
    o.onDiff({ kind: 'close', id: d.info.id, projectId: d.info.projectId });
  }
  function drop(d: Diff) {
    if (diffs.delete(d.info.id)) o.onDiff({ kind: 'close', id: d.info.id, projectId: d.info.projectId });
  }

  async function openDiff(c: Client, id: RpcId, args: unknown) {
    const a = OpenDiffArgs.safeParse(args);
    if (!a.success) return fail(c, id, RPC_INVALID_PARAMS, 'Invalid openDiff arguments');
    const { old_file_path, new_file_path, new_file_contents, tab_name } = a.data;
    if (old_file_path !== new_file_path) return fail(c, id, RPC_INVALID_PARAMS, 'Orbyte shows a diff of one file against itself only');
    if (diffs.size >= MAX_PENDING_DIFFS) return fail(c, id, RPC_INTERNAL, 'Too many diffs are waiting in Orbyte');
    let at: Located;
    try {
      at = await o.locate(new_file_path);
    } catch (err) {
      return fail(c, id, RPC_INVALID_PARAMS, err instanceof AppError ? err.message : 'The file is not inside a folder open in Orbyte');
    }
    if (!clients.has(c)) return; // the CLI left while we looked
    // A second openDiff with the same tab name replaces the first (the CLI only reuses a name for the same edit).
    for (const d of diffs.values()) if (d.client === c && d.info.tabName === tab_name) finish(d, ['TAB_CLOSED']);
    const info: IdeDiffInfo = { id: randomUUID(), projectId: at.projectId, path: at.path, tabName: tab_name, isNew: at.base === null };
    diffs.set(info.id, { info, client: c, rpcId: id, base: at.base, proposed: new_file_contents });
    o.onDiff({ kind: 'open', diff: info });
  }

  function closeTabs(c: Client, which: (d: Diff) => boolean): number {
    let n = 0;
    for (const d of [...diffs.values()]) {
      if (d.client !== c || !which(d)) continue;
      finish(d, ['TAB_CLOSED']);
      n++;
    }
    return n;
  }

  async function callTool(c: Client, id: RpcId, params: unknown) {
    const p = ToolCallParams.safeParse(params);
    if (!p.success) return fail(c, id, RPC_INVALID_PARAMS, 'Invalid tools/call parameters');
    const args = p.data.arguments ?? {};
    switch (p.data.name) {
      case 'openDiff':
        return openDiff(c, id, args);
      case 'close_tab': {
        const a = CloseTabArgs.safeParse(args);
        if (!a.success) return fail(c, id, RPC_INVALID_PARAMS, 'Invalid close_tab arguments');
        closeTabs(c, (d) => d.info.tabName === a.data.tab_name);
        return reply(c, id, text('TAB_CLOSED'));
      }
      case 'closeAllDiffTabs': {
        if (!EmptyArgs.safeParse(args).success) return fail(c, id, RPC_INVALID_PARAMS, 'closeAllDiffTabs takes no arguments');
        const n = closeTabs(c, () => true);
        return reply(c, id, text(`CLOSED_${n}_DIFF_TABS`));
      }
      case 'getDiagnostics': {
        if (!DiagnosticsArgs.safeParse(args).success) return fail(c, id, RPC_INVALID_PARAMS, 'Invalid getDiagnostics arguments');
        // Orbyte has no language server diagnostics yet: an empty list is a truthful answer.
        return reply(c, id, text('[]'));
      }
      case 'set_permission_mode': {
        if (!PermissionModeArgs.safeParse(args).success) return fail(c, id, RPC_INVALID_PARAMS, 'Invalid set_permission_mode arguments');
        return reply(c, id, text('OK')); // informational; Orbyte shows nothing for it
      }
      default:
        return fail(c, id, RPC_INVALID_PARAMS, 'Unknown tool');
    }
  }

  function onMessage(c: Client, raw: string) {
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return fail(c, null, RPC_PARSE_ERROR, 'Parse error');
    }
    if (Array.isArray(json)) return fail(c, null, RPC_INVALID_REQUEST, 'Batches are not supported');
    // A response to a request we never sent (we send none) or anything malformed.
    const m = RpcIncoming.safeParse(json);
    if (!m.success) {
      const isResponse = !!json && typeof json === 'object' && ('result' in json || 'error' in json);
      if (!isResponse) fail(c, null, RPC_INVALID_REQUEST, 'Invalid request');
      return;
    }
    const { id, method, params } = m.data;
    if (o.trace) {
      const tool = method === 'tools/call' ? ` ${String((params as { name?: unknown } | undefined)?.name)}(${Object.keys(((params as { arguments?: object } | undefined)?.arguments ?? {}) as object).join(',')})` : '';
      o.trace(`<- ${method}${id === undefined ? ' (notification)' : ` #${id}`}${tool}${method === 'initialize' ? ` ${JSON.stringify((params as { protocolVersion?: unknown } | undefined)?.protocolVersion)}` : ''}`);
    }
    if (id === undefined) {
      // Notifications: never answered.
      if (method === 'notifications/initialized') {
        c.initialized = true;
        emitStatus();
      } else if (method === 'ide_connected') {
        const pid = (params as { pid?: unknown } | undefined)?.pid;
        if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0) c.cliPid = pid;
        if (!c.initialized) {
          c.initialized = true;
          emitStatus();
        }
      }
      return;
    }
    switch (method) {
      case 'initialize': {
        const p = InitializeParams.safeParse(params);
        if (!p.success) return fail(c, id, RPC_INVALID_PARAMS, 'Invalid initialize parameters');
        return reply(c, id, {
          protocolVersion: negotiateVersion(p.data.protocolVersion),
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: IDE_NAME, version: o.version },
        });
      }
      case 'ping':
        return reply(c, id, {});
      case 'tools/list':
        return reply(c, id, { tools: TOOLS });
      case 'tools/call':
        return void callTool(c, id, params).catch(() => fail(c, id, RPC_INTERNAL, 'Internal error'));
      default:
        return fail(c, id, RPC_METHOD_NOT_FOUND, 'Method not found');
    }
  }

  async function writeLock() {
    if (port === null) return;
    const list = o.workspaceFolders();
    const next = await writeLockFile(o.lockDir, port, { workspaceFolders: list, pid: process.pid, ideName: IDE_NAME, transport: 'ws', runningInWindows: process.platform === 'win32', authToken: token });
    stamp = next;
    folders = JSON.stringify(list);
    const ledger = (await readLedger(o.ledgerFile)).filter((e) => !(e.port === next.port && e.pid === next.pid));
    await writeLedger(o.ledgerFile, [...ledger, next]);
  }

  const onExit = () => {
    if (port !== null) removeLockFileSync(o.lockDir, port);
  };

  async function startNow(): Promise<number> {
    await sweepStaleLocks(o.lockDir, o.ledgerFile).catch((err: unknown) => log(`[ide] stale lock sweep failed: ${String(err)}`));
    token = randomBytes(32).toString('hex');
    const server = new WebSocketServer({
      host: '127.0.0.1',
      port: 0,
      maxPayload: MAX_MESSAGE_BYTES,
      perMessageDeflate: false,
      clientTracking: false,
      handleProtocols: (offered) => (offered.has(SUBPROTOCOL) ? SUBPROTOCOL : false),
      verifyClient: (info, cb) => {
        o.trace?.(`upgrade: headers=[${Object.keys(info.req.headers).join(',')}] origin=${JSON.stringify(info.req.headers.origin ?? null)} host=${JSON.stringify(info.req.headers.host ?? null)} protocol=${JSON.stringify(info.req.headers['sec-websocket-protocol'] ?? null)}`);
        const refused = checkUpgrade(info.req, token, port ?? -1) ?? (clients.size >= MAX_CLIENTS ? 503 : null);
        if (refused !== null) {
          log(`[ide] refused a connection (${refused})`);
          return cb(false, refused);
        }
        cb(true);
      },
    });
    await new Promise<void>((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new AppError('INTERNAL', 'IDE bridge has no port');
    wss = server;
    port = addr.port;
    server.on('error', (err) => log(`[ide] server error: ${String(err)}`));
    server.on('connection', (ws) => {
      const c: Client = { ws, initialized: false, cliPid: null };
      clients.add(c);
      ws.on('message', (data, isBinary) => {
        if (isBinary) return ws.close(1003, 'Text frames only');
        const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data);
        onMessage(c, buf.toString('utf8'));
      });
      ws.on('error', () => undefined);
      ws.on('close', () => {
        clients.delete(c);
        for (const d of [...diffs.values()]) if (d.client === c) drop(d);
        emitStatus();
      });
    });
    try {
      await writeLock();
    } catch (err) {
      await new Promise<void>((r) => server.close(() => r()));
      wss = null;
      port = null;
      throw err;
    }
    process.on('exit', onExit);
    refreshTimer = setInterval(() => void refresh().catch(() => undefined), o.refreshMs ?? 3000);
    refreshTimer.unref();
    lastError = null;
    emitStatus();
    return port;
  }

  async function refresh() {
    if (port === null || JSON.stringify(o.workspaceFolders()) === folders) return;
    await writeLock();
  }

  async function stop() {
    if (starting) await starting.catch(() => undefined);
    starting = null;
    if (refreshTimer) clearInterval(refreshTimer);
    refreshTimer = null;
    process.off('exit', onExit);
    for (const d of [...diffs.values()]) drop(d);
    for (const c of clients) c.ws.terminate();
    clients.clear();
    const server = wss;
    wss = null;
    if (server) await new Promise<void>((r) => server.close(() => r()));
    if (stamp) {
      const s = stamp;
      await removeLockFile(o.lockDir, s);
      const ledger = await readLedger(o.ledgerFile);
      await writeLedger(o.ledgerFile, ledger.filter((e) => !(e.port === s.port && e.pid === s.pid))).catch(() => undefined);
    }
    stamp = null;
    port = null;
    emitStatus();
  }

  function notify(method: string, params: unknown): number {
    let n = 0;
    for (const c of clients) {
      if (!c.initialized) continue;
      send(c, { jsonrpc: JSONRPC, method, params });
      n++;
    }
    return n;
  }

  const get = (id: string): Diff => {
    const d = diffs.get(id);
    if (!d) throw new AppError('NOT_FOUND', 'This change is no longer waiting for a decision.');
    return d;
  };

  return {
    start() {
      if (port !== null) return Promise.resolve(port);
      starting ??= startNow().catch((err: unknown) => {
        starting = null;
        lastError = err instanceof Error ? err.message.slice(0, 300) : 'The IDE bridge could not start';
        emitStatus();
        throw err;
      });
      return starting;
    },
    stop,
    status,
    terminalEnv: (): Record<string, string> => (port === null ? {} : { CLAUDE_CODE_SSE_PORT: String(port) }),
    refresh,
    selectionChanged: (p) => notify('selection_changed', p),
    atMentioned: (p) => notify('at_mentioned', p),
    pending: () => [...diffs.values()].map((d) => ({ ...d.info })),
    preview(id) {
      const d = get(id);
      return { path: d.info.path, base: d.base, proposed: d.proposed, diff: makeDiff(d.info.path, d.base ?? '', d.proposed) };
    },
    decide(id, decision, keep) {
      const d = get(id);
      if (decision === 'reject') return finish(d, ['DIFF_REJECTED']);
      let out = d.proposed;
      if (keep) {
        const full = makeDiff(d.info.path, d.base ?? '', d.proposed);
        const total = countBlocks(full);
        const kept = new Set(keep.filter((i) => i < total));
        if (kept.size === 0) throw new AppError('VALIDATION', 'Keep at least one change, or reject.');
        if (kept.size < total) out = applyBlocks(full, kept, d.proposed.includes('\r\n') ? '\r\n' : '\n');
      }
      finish(d, ['FILE_SAVED', out]);
    },
  };
}

/** Selection notification params from 1-based inclusive lines of `content` (null lines = no selection). */
export function selectionParams(absPath: string, content: string, startLine?: number, endLine?: number): SelectionChangedParams {
  const fileUrl = pathToFileURL(absPath).href;
  if (startLine === undefined || endLine === undefined) {
    return { text: '', filePath: absPath, fileUrl, selection: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 }, isEmpty: true } };
  }
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const s = Math.min(startLine, lines.length);
  const e = Math.min(Math.max(endLine, s), lines.length);
  const picked = lines.slice(s - 1, e);
  const MAX = 64 * 1024;
  const body = picked.join('\n');
  return {
    text: body.length > MAX ? body.slice(0, MAX) : body,
    filePath: absPath,
    fileUrl,
    selection: { start: { line: s - 1, character: 0 }, end: { line: e - 1, character: picked[picked.length - 1]?.length ?? 0 }, isEmpty: false },
  };
}

export { lockPath };
