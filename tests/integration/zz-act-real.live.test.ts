import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createClaudeCodeClient } from '../../src/main/providers/claude-code';
import { createPreviewMcp } from '../../src/main/preview-mcp';
import { changedPaths, snapshotTree } from '../../src/main/agent/snapshot';
import { ClaudeCodeTarget } from '../../src/shared/schemas/providers';
import { makeTempDir } from '../fixtures/temp-dirs';

describe.runIf(process.env['ORBYTE_LIVE'] === '1')('act mode, real claude', () => {
  it('allow writes, deny blocks', async () => {
    const cwd = makeTempDir(join(tmpdir(), 'orbyte-act-'));
    const before = await snapshotTree(cwd);
    const asked: string[] = [];
    const mcp = createPreviewMcp({ tools: () => null, canWrite: () => true, approve: async (t, i) => { asked.push(`${t} ${JSON.stringify(i).slice(0, 80)}`); return !JSON.stringify(i).includes('deny.txt'); } });
    const client = createClaudeCodeClient({ target: ClaudeCodeTarget.parse({ command: 'claude', loginTermsAcknowledged: true, agentMode: 'act', model: 'haiku' }), cwd, mcpConfig: () => mcp.config() });
    const t = await client.next({ taskId: 'x', prompt: 'Create allow.txt containing "ok" and deny.txt containing "no" in the current folder.', history: [], signal: new AbortController().signal });
    mcp.stop();
    console.log('ASKED', asked, 'TURN', JSON.stringify(t).slice(0, 300));
    expect(changedPaths(before, await snapshotTree(cwd))).toEqual(['allow.txt']);
    expect(existsSync(join(cwd, 'allow.txt'))).toBe(true);
    expect(existsSync(join(cwd, 'deny.txt'))).toBe(false);
    expect(readFileSync(join(cwd, 'allow.txt'), 'utf8')).toContain('ok');
  }, 240000);
});
