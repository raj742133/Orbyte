// highlight_code / clear_highlights (C): the board/tools MCP server validates the path and line ranges against the real
// workspace (policy-checked read), then emits editor:highlight. Nothing is written to disk.
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createPreviewMcp, PREVIEW_MCP_TOOL_NAMES } from '../../src/main/preview-mcp';
import { createWorkspace } from '../../src/main/workspace';
import { createWorkspacePolicy, openWorkspaceRoot } from '../../src/main/fs-policy';
import { EditorHighlightEvent } from '../../src/shared/schemas/editor';
import { isHighlightEvent } from '../../src/renderer/src/highlights';
import { makeTempDir } from '../fixtures/temp-dirs';

let mcp: ReturnType<typeof createPreviewMcp> | null = null;
afterEach(() => {
  mcp?.stop();
  mcp = null;
});

async function boot(open = true) {
  const base = makeTempDir(join(tmpdir(), 'orbyte-hl-'));
  const dir = join(base, 'ws');
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'a.ts'), 'one\ntwo\nthree\nfour\n');
  writeFileSync(join(base, 'outside.ts'), 'x\n');
  const ws = createWorkspace(createWorkspacePolicy(await openWorkspaceRoot(dir)));
  const events: unknown[] = [];
  mcp = createPreviewMcp({
    tools: () => null,
    canWrite: () => true,
    highlight: { files: () => (open ? { id: 'default', read: (rel) => ws.read(rel) } : null), emit: (e) => events.push(e) },
  });
  const cfg = JSON.parse(await mcp.config()).mcpServers['orbyte-preview'] as { url: string; headers: { Authorization: string } };
  const call = async (name: string, args: unknown) =>
    ((await (await fetch(cfg.url, { method: 'POST', headers: { 'content-type': 'application/json', Authorization: cfg.headers.Authorization }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })).json()) as { result: { content: { text: string }[]; isError: boolean } }).result;
  const list = async () => ((await (await fetch(cfg.url, { method: 'POST', headers: { 'content-type': 'application/json', Authorization: cfg.headers.Authorization }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })).json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
  const listFull = async () => ((await (await fetch(cfg.url, { method: 'POST', headers: { 'content-type': 'application/json', Authorization: cfg.headers.Authorization }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })).json()) as { result: { tools: { name: string; annotations?: unknown }[] } }).result.tools;
  return { call, list, listFull, events };
}

describe('highlight tools', () => {
  it('are listed and pre-allowed (read-only: they change nothing on disk)', async () => {
    const s = await boot();
    expect(await s.list()).toEqual(expect.arrayContaining(['highlight_code', 'clear_highlights']));
    expect(PREVIEW_MCP_TOOL_NAMES).toEqual(expect.arrayContaining(['mcp__orbyte-preview__highlight_code', 'mcp__orbyte-preview__clear_highlights']));
  });

  it('are marked readOnlyHint, so claude runs them in plan mode (chat turns); write tools are not', async () => {
    const s = await boot();
    const tools = await s.listFull();
    for (const n of ['open_file', 'highlight_code', 'clear_highlights']) expect(tools.find((t) => t.name === n)?.annotations, n).toEqual({ readOnlyHint: true });
    for (const t of tools.filter((x) => /^preview_(click|type)/.test(x.name))) expect(t.annotations, t.name).toBeUndefined();
  });

  it('highlight_code emits a validated event, clamping endLine to the file', async () => {
    const s = await boot();
    const r = await s.call('highlight_code', { path: 'src\\a.ts', ranges: [{ startLine: 2, endLine: 3, label: 'the bug' }, { startLine: 4, endLine: 99 }] });
    expect(r.isError).toBe(false);
    expect(s.events).toHaveLength(1);
    const e = EditorHighlightEvent.parse(s.events[0]);
    expect(e).toMatchObject({ projectId: 'default', path: 'src/a.ts', clear: false, ranges: [{ startLine: 2, endLine: 3, label: 'the bug' }, { startLine: 4, endLine: 5 }] });
    expect(isHighlightEvent(e)).toBe(true);
  });

  it('refuses paths outside the workspace, missing files, lines past the end and bad ranges', async () => {
    const s = await boot();
    for (const args of [
      { path: '../outside.ts', ranges: [{ startLine: 1, endLine: 1 }] },
      { path: 'C:/Windows/win.ini', ranges: [{ startLine: 1, endLine: 1 }] },
      { path: 'missing.ts', ranges: [{ startLine: 1, endLine: 1 }] },
      { path: 'src/a.ts', ranges: [{ startLine: 50, endLine: 60 }] },
      { path: 'src/a.ts', ranges: [{ startLine: 3, endLine: 1 }] },
      { path: 'src/a.ts', ranges: [] },
      { path: 'src/a.ts', ranges: Array.from({ length: 21 }, () => ({ startLine: 1, endLine: 1 })) },
      { path: 'src/a.ts', ranges: [{ startLine: 1, endLine: 1, label: 'x'.repeat(121) }] },
      { path: 'src/a.ts', ranges: [{ startLine: 1, endLine: 1 }], extra: true },
    ]) expect((await s.call('highlight_code', args)).isError, JSON.stringify(args).slice(0, 80)).toBe(true);
    expect(s.events).toHaveLength(0);
  });

  it('clear_highlights clears one file or all', async () => {
    const s = await boot();
    expect((await s.call('clear_highlights', { path: 'src/a.ts' })).isError).toBe(false);
    expect((await s.call('clear_highlights', {})).isError).toBe(false);
    expect(s.events).toMatchObject([{ path: 'src/a.ts', clear: true, ranges: [] }, { clear: true, ranges: [] }]);
    expect((s.events[1] as { path?: string }).path).toBeUndefined();
    expect((await s.call('clear_highlights', { path: '../x' })).isError).toBe(true);
  });

  it('open_file is listed and pre-allowed; it opens or highlights, checked against the real workspace', async () => {
    const s = await boot();
    expect(await s.list()).toContain('open_file');
    expect(PREVIEW_MCP_TOOL_NAMES).toContain('mcp__orbyte-preview__open_file');
    expect((await s.call('open_file', { path: 'src/a.ts' })).isError).toBe(false);
    expect((await s.call('open_file', { path: 'src/a.ts', startLine: 2, endLine: 40 })).isError).toBe(false);
    expect(s.events.map((e) => EditorHighlightEvent.parse(e))).toMatchObject([
      { path: 'src/a.ts', ranges: [], open: true, clear: false },
      { path: 'src/a.ts', ranges: [{ startLine: 2, endLine: 5 }], clear: false },
    ]);
    for (const args of [{ path: '../outside.ts' }, { path: join(tmpdir(), 'x.ts') }, { path: 'missing.ts' }, { path: 'src/a.ts', startLine: 50 }, { path: 'src/a.ts', endLine: 2 }, {}]) {
      expect((await s.call('open_file', args)).isError, JSON.stringify(args)).toBe(true);
    }
    expect(s.events).toHaveLength(2);
  });

  it('without an open folder nothing is emitted', async () => {
    const s = await boot(false);
    expect((await s.call('highlight_code', { path: 'src/a.ts', ranges: [{ startLine: 1, endLine: 1 }] })).isError).toBe(true);
    expect(s.events).toHaveLength(0);
  });
});

describe('renderer shape check', () => {
  it('drops malformed events', () => {
    expect(isHighlightEvent({ projectId: 'p', clear: false, ranges: [{ startLine: 0, endLine: 1 }] })).toBe(false);
    expect(isHighlightEvent({ projectId: 'p', clear: false, path: '../x', ranges: [] })).toBe(false);
    expect(isHighlightEvent({ projectId: 'p', clear: false, ranges: [{ startLine: 2, endLine: 1 }] })).toBe(false);
    expect(isHighlightEvent(null)).toBe(false);
    expect(isHighlightEvent({ projectId: 'p', clear: true, ranges: [] })).toBe(true);
  });
});
