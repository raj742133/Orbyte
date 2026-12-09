// Claude Code IDE bridge: a fake MCP client over a real loopback WebSocket drives the server the way claude.exe does.
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { makeTempDir } from '../fixtures/temp-dirs';
import { AppError } from '../../src/main/errors';
import { lockPath } from '../../src/main/ide-bridge/lock-file';
import { locateForDiff, type ProjectRoot } from '../../src/main/ide-bridge/locate';
import { AUTH_HEADER, createIdeBridge, selectionParams, type IdeBridge } from '../../src/main/ide-bridge/server';
import type { IdeDiffEvent, IdeStatus } from '../../src/shared/schemas/ide';

interface Rig {
  bridge: IdeBridge;
  port: number;
  token: string;
  lockDir: string;
  root: string;
  diffs: IdeDiffEvent[];
  statuses: IdeStatus[];
}
const rigs: IdeBridge[] = [];
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const s of sockets.splice(0)) s.terminate();
  for (const b of rigs.splice(0)) await b.stop();
});

async function rig(): Promise<Rig> {
  const base = makeTempDir(join(tmpdir(), 'orbyte-ide-'));
  const root = realpathSync.native(join(base, '.'));
  const ws = join(root, 'ws');
  mkdirSync(ws);
  writeFileSync(join(ws, 'a.txt'), 'one\ntwo\nthree\nfour\nfive\n');
  const lockDir = join(root, 'claude', 'ide');
  const project: ProjectRoot = {
    id: 'default',
    root: ws,
    read: async (rel) => {
      try {
        return { content: readFileSync(join(ws, rel), 'utf8') };
      } catch {
        throw new AppError('NOT_FOUND', 'File not found');
      }
    },
  };
  const diffs: IdeDiffEvent[] = [];
  const statuses: IdeStatus[] = [];
  const bridge = createIdeBridge({
    lockDir,
    ledgerFile: join(root, 'ledger.json'),
    version: '9.9.9',
    workspaceFolders: () => [ws],
    locate: (abs) => locateForDiff(abs, [project]),
    onDiff: (e) => diffs.push(e),
    onStatus: (s) => statuses.push(s),
  });
  rigs.push(bridge);
  const port = await bridge.start();
  const token = JSON.parse(readFileSync(lockPath(lockDir, port), 'utf8')).authToken as string;
  return { bridge, port, token, lockDir, root: ws, diffs, statuses };
}

/** Upgrade outcome: 'open' or the HTTP status the server refused with. */
function tryConnect(port: number, headers: Record<string, string>, protocols: string[] = ['mcp'], opts: WebSocket.ClientOptions = {}): Promise<'open' | number> {
  return new Promise((resolve) => {
    const s = new WebSocket(`ws://127.0.0.1:${port}`, protocols, { headers, ...opts });
    sockets.push(s);
    s.on('open', () => resolve('open'));
    s.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
    s.on('error', () => resolve(-1));
  });
}

/** A minimal MCP client: request() awaits the response with that id; notes collects notifications. */
async function client(r: Rig) {
  const s = new WebSocket(`ws://127.0.0.1:${r.port}`, ['mcp'], { headers: { [AUTH_HEADER]: r.token } });
  sockets.push(s);
  const waiting = new Map<number | string, (m: Record<string, unknown>) => void>();
  const notes: Array<{ method: string; params: unknown }> = [];
  const loose: Array<Record<string, unknown>> = [];
  s.on('message', (d) => {
    const m = JSON.parse(String(d)) as Record<string, unknown>;
    if ('method' in m) notes.push(m as { method: string; params: unknown });
    else if (m.id !== null && m.id !== undefined && waiting.has(m.id as number)) waiting.get(m.id as number)!(m);
    else loose.push(m);
  });
  await new Promise<void>((res, rej) => (s.once('open', () => res()), s.once('error', rej)));
  let next = 1;
  const request = (method: string, params?: unknown) =>
    new Promise<Record<string, unknown>>((res) => {
      const id = next++;
      waiting.set(id, res);
      s.send(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }));
    });
  const notify = (method: string, params?: unknown) => s.send(JSON.stringify({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) }));
  const init = async () => {
    const res = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake-claude', version: '0' } });
    notify('notifications/initialized');
    notify('ide_connected', { pid: 4242 });
    return res;
  };
  return { s, request, notify, init, notes, loose };
}
const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
};
const texts = (m: Record<string, unknown>) => ((m.result as { content: Array<{ text: string }> }).content ?? []).map((c) => c.text);

describe('IDE bridge: connection checks', () => {
  it('writes a lock file the CLI can use and gives terminals the port', async () => {
    const r = await rig();
    const lock = JSON.parse(readFileSync(lockPath(r.lockDir, r.port), 'utf8'));
    expect(lock).toEqual({ workspaceFolders: [r.root], pid: process.pid, ideName: 'Orbyte', transport: 'ws', runningInWindows: process.platform === 'win32', authToken: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(r.bridge.terminalEnv()).toEqual({ CLAUDE_CODE_SSE_PORT: String(r.port) });
    await r.bridge.stop();
    expect(existsSync(lockPath(r.lockDir, r.port))).toBe(false);
    expect(r.bridge.terminalEnv()).toEqual({});
  });

  it('refuses a missing or wrong token, a missing subprotocol, any Origin and a foreign Host', async () => {
    const r = await rig();
    expect(await tryConnect(r.port, {})).toBe(401);
    expect(await tryConnect(r.port, { [AUTH_HEADER]: 'b'.repeat(64) })).toBe(401);
    expect(await tryConnect(r.port, { [AUTH_HEADER]: r.token.slice(0, -1) })).toBe(401);
    expect(await tryConnect(r.port, { [AUTH_HEADER]: r.token }, [])).toBe(400);
    expect(await tryConnect(r.port, { [AUTH_HEADER]: r.token }, ['other'])).toBe(400);
    expect(await tryConnect(r.port, { [AUTH_HEADER]: r.token }, ['mcp'], { origin: 'http://127.0.0.1:' + r.port })).toBe(403);
    expect(await tryConnect(r.port, { [AUTH_HEADER]: r.token, Host: `evil.example:${r.port}` })).toBe(403);
    expect(await tryConnect(r.port, { [AUTH_HEADER]: r.token })).toBe('open');
  });

  it('closes on a binary frame', async () => {
    const r = await rig();
    const c = await client(r);
    const closed = new Promise<number>((res) => c.s.on('close', (code) => res(code)));
    c.s.send(Buffer.from([1, 2, 3]), { binary: true });
    expect(await closed).toBe(1003);
  });
});

describe('IDE bridge: MCP over JSON-RPC', () => {
  it('initialize, tools/list, ping and connection status', async () => {
    const r = await rig();
    const c = await client(r);
    const res = await c.init();
    expect(res.result).toEqual({ protocolVersion: '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'Orbyte', version: '9.9.9' } });
    await until(() => r.bridge.status().clients === 1);
    expect(r.statuses.at(-1)?.clients).toBe(1);
    const tools = (await c.request('tools/list')).result as { tools: Array<{ name: string }> };
    expect(tools.tools.map((t) => t.name)).toEqual(['openDiff', 'close_tab', 'closeAllDiffTabs', 'getDiagnostics']);
    expect((await c.request('ping')).result).toEqual({});
    expect(texts(await c.request('tools/call', { name: 'getDiagnostics', arguments: {} }))).toEqual(['[]']);
    // An unknown protocol version is answered with the newest supported one.
    expect(((await c.request('initialize', { protocolVersion: '1999-01-01' })).result as { protocolVersion: string }).protocolVersion).toBe('2025-11-25');
    c.s.close();
    await until(() => r.bridge.status().clients === 0);
  });

  it('rejects malformed messages and arguments with JSON-RPC errors', async () => {
    const r = await rig();
    const c = await client(r);
    await c.init();
    c.s.send('{not json');
    c.s.send(JSON.stringify([{ jsonrpc: '2.0', id: 99, method: 'ping' }]));
    c.s.send(JSON.stringify({ jsonrpc: '1.0', id: 98, method: 'ping' }));
    await until(() => c.loose.length === 3);
    expect(c.loose.map((m) => (m.error as { code: number }).code)).toEqual([-32700, -32600, -32600]);
    const code = (m: Record<string, unknown>) => (m.error as { code: number } | undefined)?.code;
    expect(code(await c.request('nope/method'))).toBe(-32601);
    expect(code(await c.request('initialize', { protocolVersion: 5 }))).toBe(-32602);
    expect(code(await c.request('tools/call', { name: 'unknownTool', arguments: {} }))).toBe(-32602);
    expect(code(await c.request('tools/call', { name: 'openDiff', arguments: { old_file_path: 'x' } }))).toBe(-32602);
    expect(code(await c.request('tools/call', { name: 'openDiff', arguments: { old_file_path: 'a', new_file_path: 'a', new_file_contents: 'x', tab_name: 't', extra: 1 } }))).toBe(-32602);
    expect(code(await c.request('tools/call', { name: 'close_tab', arguments: { tab_name: 5 } }))).toBe(-32602);
    expect(code(await c.request('tools/call', { name: 'getDiagnostics', arguments: { uri: 1 } }))).toBe(-32602);
    expect(code(await c.request('tools/call', { name: 'closeAllDiffTabs', arguments: { x: 1 } }))).toBe(-32602);
    expect(r.diffs).toEqual([]);
  });

  it('openDiff outside an open workspace, through .git or with two different paths is refused', async () => {
    const r = await rig();
    const c = await client(r);
    await c.init();
    const open = (p: string, q = p) => c.request('tools/call', { name: 'openDiff', arguments: { old_file_path: p, new_file_path: q, new_file_contents: 'x', tab_name: 't' } });
    const code = (m: Record<string, unknown>) => (m.error as { code: number } | undefined)?.code;
    expect(code(await open(join(r.root, '..', 'outside.txt')))).toBe(-32602);
    expect(code(await open('relative.txt'))).toBe(-32602);
    expect(code(await open(join(r.root, '.git', 'config')))).toBe(-32602);
    expect(code(await open(join(r.root, 'a.txt'), join(r.root, 'b.txt')))).toBe(-32602);
    expect(r.diffs).toEqual([]);
  });
});

describe('IDE bridge: openDiff review flow', () => {
  const proposed = 'one\nTWO\nthree\nfour\nFIVE\n';
  async function opened() {
    const r = await rig();
    const c = await client(r);
    await c.init();
    const answer = c.request('tools/call', { name: 'openDiff', arguments: { old_file_path: join(r.root, 'a.txt'), new_file_path: join(r.root, 'a.txt'), new_file_contents: proposed, tab_name: '✻ [Claude Code] a.txt (abc123) ⧉' } });
    await until(() => r.diffs.length === 1);
    const ev = r.diffs[0]!;
    if (ev.kind !== 'open') throw new Error('expected open');
    return { r, c, answer, id: ev.diff.id, ev };
  }

  it('shows the proposal and Accept answers FILE_SAVED with the text; Orbyte does not write the file', async () => {
    const { r, answer, id, ev } = await opened();
    expect(ev.kind === 'open' && ev.diff).toMatchObject({ projectId: 'default', path: 'a.txt', isNew: false });
    expect(r.bridge.pending().map((d) => d.id)).toEqual([id]);
    const p = r.bridge.preview(id);
    expect(p).toMatchObject({ path: 'a.txt', base: 'one\ntwo\nthree\nfour\nfive\n', proposed });
    r.bridge.decide(id, 'accept');
    expect(texts(await answer)).toEqual(['FILE_SAVED', proposed]);
    expect(readFileSync(join(r.root, 'a.txt'), 'utf8')).toBe('one\ntwo\nthree\nfour\nfive\n');
    expect(r.diffs.at(-1)).toEqual({ kind: 'close', id, projectId: 'default' });
    expect(r.bridge.pending()).toEqual([]);
    expect(() => r.bridge.decide(id, 'accept')).toThrow(/no longer waiting/);
  });

  it('Accept with some change blocks unchecked returns only the kept changes', async () => {
    const { r, answer, id } = await opened();
    r.bridge.decide(id, 'accept', [1]);
    expect(texts(await answer)).toEqual(['FILE_SAVED', 'one\ntwo\nthree\nfour\nFIVE\n']);
    expect(() => r.bridge.decide(id, 'accept', [0])).toThrow();
  });

  it('keep must name at least one existing block', async () => {
    const { r, id } = await opened();
    expect(() => r.bridge.decide(id, 'accept', [7])).toThrow(/at least one/);
    expect(r.bridge.pending()).toHaveLength(1);
  });

  it('Reject answers DIFF_REJECTED', async () => {
    const { r, answer, id } = await opened();
    r.bridge.decide(id, 'reject');
    expect(texts(await answer)).toEqual(['DIFF_REJECTED']);
    expect(readFileSync(join(r.root, 'a.txt'), 'utf8')).toBe('one\ntwo\nthree\nfour\nfive\n');
  });

  it('close_tab from the CLI (answered in the terminal) closes the review with TAB_CLOSED', async () => {
    const { r, c, answer, id } = await opened();
    const closed = await c.request('tools/call', { name: 'close_tab', arguments: { tab_name: '✻ [Claude Code] a.txt (abc123) ⧉' } });
    expect(texts(closed)).toEqual(['TAB_CLOSED']);
    expect(texts(await answer)).toEqual(['TAB_CLOSED']);
    expect(r.diffs.at(-1)).toEqual({ kind: 'close', id, projectId: 'default' });
  });

  it('closeAllDiffTabs and a disconnect drop pending reviews', async () => {
    const { r, c, answer } = await opened();
    expect(texts(await c.request('tools/call', { name: 'closeAllDiffTabs', arguments: {} }))).toEqual(['CLOSED_1_DIFF_TABS']);
    expect(texts(await answer)).toEqual(['TAB_CLOSED']);
    const again = c.request('tools/call', { name: 'openDiff', arguments: { old_file_path: join(r.root, 'new.txt'), new_file_path: join(r.root, 'new.txt'), new_file_contents: 'hi\n', tab_name: 'n' } });
    void again;
    await until(() => r.bridge.pending().length === 1);
    expect(r.bridge.pending()[0]).toMatchObject({ path: 'new.txt', isNew: true });
    c.s.terminate();
    await until(() => r.bridge.pending().length === 0);
    expect(r.diffs.at(-1)?.kind).toBe('close');
  });

  it('sends selection_changed and at_mentioned only to initialized clients', async () => {
    const r = await rig();
    const early = await client(r); // never initializes
    const c = await client(r);
    await c.init();
    await until(() => r.bridge.status().clients === 1);
    const abs = join(r.root, 'a.txt');
    expect(r.bridge.selectionChanged(selectionParams(abs, readFileSync(abs, 'utf8'), 2, 3))).toBe(1);
    expect(r.bridge.atMentioned({ filePath: abs, lineStart: 1, lineEnd: 2 })).toBe(1);
    await until(() => c.notes.length === 2);
    expect(c.notes[0]).toEqual({
      jsonrpc: '2.0',
      method: 'selection_changed',
      params: { text: 'two\nthree', filePath: abs, fileUrl: expect.stringMatching(/^file:\/\//), selection: { start: { line: 1, character: 0 }, end: { line: 2, character: 5 }, isEmpty: false } },
    });
    expect(c.notes[1]).toEqual({ jsonrpc: '2.0', method: 'at_mentioned', params: { filePath: abs, lineStart: 1, lineEnd: 2 } });
    expect(early.notes).toEqual([]);
    expect(selectionParams(abs, 'x', undefined, undefined).selection.isEmpty).toBe(true);
  });
});
