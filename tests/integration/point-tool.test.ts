// point_at over the real loopback MCP server: listed with readOnlyHint (so it works in plan-mode chat turns), allowed
// for --allowedTools, validates the target against the fixed registry, and hands main only validated arguments.
import { afterEach, describe, expect, it } from 'vitest';
import { createPreviewMcp, PREVIEW_MCP_TOOL_NAMES, READ_ONLY_TOOLS } from '../../src/main/preview-mcp';
import type { PointArgs } from '../../src/shared/schemas/point';

let mcp: ReturnType<typeof createPreviewMcp> | null = null;
afterEach(() => {
  mcp?.stop();
  mcp = null;
});

async function boot(point?: (a: PointArgs) => void) {
  mcp = createPreviewMcp({ tools: () => null, canWrite: () => true, ...(point ? { point } : {}) });
  const cfg = JSON.parse(await mcp.config()).mcpServers['orbyte-preview'] as { url: string; headers: { Authorization: string } };
  return async (method: string, params?: unknown) =>
    (await (await fetch(cfg.url, { method: 'POST', headers: { 'content-type': 'application/json', Authorization: cfg.headers.Authorization }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()) as { result?: any };
}

describe('point_at MCP tool', () => {
  it('is listed read-only with the registry ids, and allowed for the CLI', async () => {
    const rpc = await boot(() => undefined);
    const tools = (await rpc('tools/list')).result.tools as Array<{ name: string; inputSchema: any; annotations?: { readOnlyHint?: boolean }; description: string }>;
    const t = tools.find((x) => x.name === 'point_at')!;
    expect(t).toBeTruthy();
    expect(t.annotations?.readOnlyHint).toBe(true);
    expect(t.inputSchema.properties.target.enum).toContain('board-tab');
    expect(t.description).toMatch(/Read-only/);
    expect(READ_ONLY_TOOLS.has('point_at')).toBe(true);
    expect(PREVIEW_MCP_TOOL_NAMES).toContain('mcp__orbyte-preview__point_at');
  });
  it('is not offered when main gives no pointer', async () => {
    const rpc = await boot();
    const tools = (await rpc('tools/list')).result.tools as Array<{ name: string }>;
    expect(tools.some((x) => x.name === 'point_at')).toBe(false);
  });
  it('passes only validated targets to main', async () => {
    const got: PointArgs[] = [];
    const rpc = await boot((a) => got.push(a));
    const ok = (await rpc('tools/call', { name: 'point_at', arguments: { target: 'status-line', label: 'Your chats' } })).result;
    expect(ok.isError).toBe(false);
    expect(ok.content[0].text).toMatch(/Pointing at status-line/);
    for (const bad of [{ target: '#root' }, { target: 'board-tab', selector: 'body' }, {}, { target: 'board-tab', label: 'x'.repeat(200) }]) {
      const r = (await rpc('tools/call', { name: 'point_at', arguments: bad })).result;
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toMatch(/Invalid arguments/);
    }
    expect(got).toEqual([{ target: 'status-line', label: 'Your chats' }]);
  });
});
