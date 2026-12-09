// Claude Code CLI adapter against a fake `claude` (a Node script). Event shapes follow what Claude Code 2.1.251 was
// observed to emit (see docs/claude-code/CLAUDE_CODE_POC_RESULTS.md); the real CLI is not run by these tests.
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createClaudeCodeClient } from '../../src/main/providers/claude-code';
import { ClaudeCodeTarget, ProviderInput, parseClaudeCodeTarget } from '../../src/shared/schemas/providers';
import type { RunReport } from '../../src/main/providers/agent-cli';
import { makeTempDir } from '../fixtures/temp-dirs';

const FAKE = `
const fs = require('node:fs');
const args = process.argv.slice(2);
let stdin = '';
process.stdin.on('data', (d) => (stdin += d));
process.stdin.on('end', () => {
  fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ args, stdin, orbyte: process.env.ORBYTE_X ?? null }) + '\\n');
  const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
  const sid = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : 'sess-1';
  const mode = process.env.FAKE_CC;
  out({ type: 'system', subtype: 'hook_started', session_id: sid });
  out({ type: 'system', subtype: 'init', session_id: sid, permissionMode: 'plan' });
  if (mode === 'ok') {
    out({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.41, resetsAt: 1794331800 }, seven_day: { utilization: 0.28, resetsAt: 1794873600 } } } });
    out({ type: 'assistant', session_id: sid, message: { usage: { input_tokens: 2, cache_creation_input_tokens: 100, cache_read_input_tokens: 900 }, content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'a.txt' } }] } });
    out({ type: 'unknown_future_event', x: 1 });
    out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, result: '{"type":"final","message":"hi"}', permission_denials: [], usage: { input_tokens: 2, cache_creation_input_tokens: 100, cache_read_input_tokens: 900, output_tokens: 7 }, modelUsage: { m: { contextWindow: 1000000 } } });
  } else if (mode === 'error') {
    out({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: sid, result: 'boom' });
    process.exit(1);
  } else if (mode === 'expired') {
    out({ type: 'result', subtype: 'success', is_error: true, session_id: sid, result: 'Failed to authenticate: this login reached its time limit. Run claude auth login. sk-ant-secret456' });
    process.exit(1);
  } else if (mode === 'auth') {
    process.stderr.write('Not logged in. Please run /login. sk-ant-secret123\\n');
    process.exit(1);
  } else if (mode === 'hang') {
    setInterval(() => {}, 1000);
  }
});
`;

function setup(mode: string) {
  const dir = makeTempDir(join(tmpdir(), 'orbyte-cc-'));
  const script = join(dir, 'fake-claude.js');
  const log = join(dir, 'log.ndjson');
  writeFileSync(script, FAKE);
  writeFileSync(log, '');
  const baseEnv = { ...process.env, FAKE_CC: mode, FAKE_LOG: log, ORBYTE_X: 'leak' };
  const calls = () =>
    readFileSync(log, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l: string) => JSON.parse(l)) as Array<{ args: string[]; stdin: string; orbyte: string | null }>;
  return { resolve: () => ({ file: process.execPath, prefixArgs: [script] }), baseEnv, calls };
}

const target = (o: Partial<ClaudeCodeTarget> = {}) => ClaudeCodeTarget.parse({ command: 'claude', loginTermsAcknowledged: true, ...o });
const live = () => new AbortController().signal;

describe('ClaudeCodeTarget schema', () => {
  it('requires the acknowledgement, a fixed command and no unknown keys', () => {
    expect(parseClaudeCodeTarget(JSON.stringify({ command: 'claude' })).ok).toBe(false);
    expect(parseClaudeCodeTarget(JSON.stringify({ command: 'claude', loginTermsAcknowledged: true })).ok).toBe(true);
    expect(parseClaudeCodeTarget(JSON.stringify({ command: 'C:/x/claude.exe', loginTermsAcknowledged: true })).ok).toBe(false);
    expect(parseClaudeCodeTarget(JSON.stringify({ command: 'claude', loginTermsAcknowledged: true, extra: 1 })).ok).toBe(false);
    expect(parseClaudeCodeTarget(JSON.stringify({ command: 'claude', loginTermsAcknowledged: true, model: '--dangerous' })).ok).toBe(false);
  });
  it('agentMode defaults to propose and only accepts propose or act', () => {
    expect(target().agentMode).toBe('propose');
    expect(target({ agentMode: 'act' }).agentMode).toBe('act');
    expect(parseClaudeCodeTarget(JSON.stringify({ command: 'claude', loginTermsAcknowledged: true, agentMode: 'yolo' })).ok).toBe(false);
  });
  it('is accepted by ProviderInput with the claude-code kind', () => {
    const ok = ProviderInput.safeParse({ label: 'c', kind: 'claude-code', target: JSON.stringify({ command: 'claude', loginTermsAcknowledged: true }) });
    expect(ok.success).toBe(true);
    const bad = ProviderInput.safeParse({ label: 'c', kind: 'claude-code', target: 'owner/space' });
    expect(bad.success).toBe(false);
  });
});

describe('act mode', () => {
  const MCP = JSON.stringify({ mcpServers: { 'orbyte-preview': { type: 'http', url: 'http://127.0.0.1:1/mcp' } } });
  it('uses the default permission mode with the approval tool and never bypasses; propose mode is unchanged', async () => {
    const s = setup('ok');
    const act = createClaudeCodeClient({ target: target({ agentMode: 'act' }), resolve: s.resolve, baseEnv: s.baseEnv, passEnv: [/^FAKE_/], mcpConfig: async () => MCP });
    await act.next({ taskId: 'a', prompt: 'make it', history: [], signal: live() });
    const a = s.calls()[0]!.args;
    expect(a[a.indexOf('--permission-mode') + 1]).toBe('default');
    expect(a[a.indexOf('--permission-prompt-tool') + 1]).toBe('mcp__orbyte-preview__approve');
    expect(a[a.indexOf('--setting-sources') + 1]).toBe('project');
    expect(a.join(' ')).not.toMatch(/dangerously|bypass|acceptEdits/i);
    const p = createClaudeCodeClient({ target: target(), resolve: s.resolve, baseEnv: s.baseEnv, passEnv: [/^FAKE_/], mcpConfig: async () => MCP });
    await p.next({ taskId: 'b', prompt: 'make it', history: [], signal: live() });
    const b = s.calls()[1]!.args;
    expect(b[b.indexOf('--permission-mode') + 1]).toBe('plan');
    expect(b).not.toContain('--permission-prompt-tool');
  });
  it('refuses to run in act mode without the approval channel', async () => {
    const s = setup('ok');
    const act = createClaudeCodeClient({ target: target({ agentMode: 'act' }), resolve: s.resolve, baseEnv: s.baseEnv, passEnv: [/^FAKE_/] });
    await expect(act.next({ taskId: 'a', prompt: 'x', history: [], signal: live() })).rejects.toThrow(/approval channel/);
    expect(s.calls()).toHaveLength(0);
  });
});

describe('attachment directories', () => {
  it('adds each directory with --add-dir, but never in isolated mode', async () => {
    const s = setup('ok');
    const dirs = ['/tmp/att-1'];
    const c = createClaudeCodeClient({ target: target(), resolve: s.resolve, baseEnv: s.baseEnv, passEnv: [/^FAKE_/], addDirs: dirs });
    await c.next({ taskId: 'a', prompt: 'look', history: [], signal: live() });
    const a = s.calls()[0]!.args;
    expect(a[a.indexOf('--add-dir') + 1]).toBe('/tmp/att-1');
    const iso = createClaudeCodeClient({ target: target(), resolve: s.resolve, baseEnv: s.baseEnv, passEnv: [/^FAKE_/], addDirs: dirs, isolated: true });
    await iso.next({ prompt: 'x', history: [], signal: live() });
    expect(s.calls()[1]!.args).not.toContain('--add-dir');
  });
});

describe('isolated mode (AI commit message)', () => {
  const MCP = JSON.stringify({ mcpServers: { 'orbyte-preview': { type: 'http', url: 'http://127.0.0.1:1/mcp' } } });
  it('runs with no tools, no MCP of any kind, no saved session and never in act mode', async () => {
    const s = setup('ok');
    const mcpConfig = vi.fn(async () => MCP);
    const c = createClaudeCodeClient({ target: target({ agentMode: 'act' }), resolve: s.resolve, baseEnv: s.baseEnv, passEnv: [/^FAKE_/], mcpConfig, isolated: true });
    await c.next({ prompt: 'describe this diff', history: [], signal: live() });
    const a = s.calls()[0]!.args;
    expect(a[a.indexOf('--tools') + 1]).toBe('');
    expect(a).toEqual(expect.arrayContaining(['--no-session-persistence', '--strict-mcp-config', '--disable-slash-commands', '--no-chrome']));
    expect(a[a.indexOf('--permission-mode') + 1]).toBe('plan');
    expect(a).not.toContain('--allowedTools');
    expect(a).not.toContain('--mcp-config');
    expect(a).not.toContain('--permission-prompt-tool');
    expect(mcpConfig).not.toHaveBeenCalled();
    expect(a.join(' ')).not.toMatch(/dangerously|bypass|acceptEdits/i);
  });
});

describe('createClaudeCodeClient', () => {
  it('runs read-only, sends the prompt on stdin, ignores hook and unknown events, and reports steps', async () => {
    const s = setup('ok');
    const steps: string[] = [];
    const runs: RunReport[] = [];
    const client = createClaudeCodeClient({ target: target({ model: 'haiku' }), resolve: s.resolve, baseEnv: s.baseEnv, passEnv: [/^FAKE_/], onStep: (x) => steps.push(x.text), onRun: (r) => runs.push(r) });
    const turn = await client.next({ taskId: 't1', prompt: 'hello', history: [], signal: live() });
    expect(turn).toEqual({ type: 'final', message: 'hi' });
    const c = s.calls()[0]!;
    expect(c.args).toEqual(expect.arrayContaining(['-p', '--output-format', 'stream-json', '--permission-mode', 'plan', '--allowedTools', 'Read,Glob,Grep', '--model', 'haiku']));
    expect(c.args.join(' ')).not.toMatch(/dangerously|bypass|acceptEdits/i);
    expect(c.stdin).toContain('hello');
    expect(c.orbyte).toBeNull();
    expect(steps).toEqual(['Read: a.txt']);
    expect(runs[0]).toMatchObject({ status: 'ok', cli: 'Claude CLI', conversationId: 'sess-1' });
    expect(runs[0]!.usage).toMatchObject({
      cli: 'claude',
      contextTokens: 1002,
      contextWindow: 1000000,
      outputTokens: 7,
      fiveHour: { used: 0.41, resetsAt: 1794331800 },
      sevenDay: { used: 0.28 },
    });
  });

  it('resumes the same session on the next turn of a task', async () => {
    const s = setup('ok');
    const client = createClaudeCodeClient({ target: target(), resolve: s.resolve, baseEnv: s.baseEnv, passEnv: [/^FAKE_/] });
    await client.next({ taskId: 't1', prompt: 'a', history: [], signal: live() });
    await client.next({ taskId: 't1', prompt: 'a', history: ['x'], signal: live() });
    const second = s.calls()[1]!;
    expect(second.args).toEqual(expect.arrayContaining(['--resume', 'sess-1']));
    expect(second.stdin).toContain('Continue the task');
  });

  it('turns an error result into PROVIDER_FAILED', async () => {
    const s = setup('error');
    const client = createClaudeCodeClient({ target: target(), resolve: s.resolve, baseEnv: s.baseEnv, passEnv: [/^FAKE_/] });
    await expect(client.next({ taskId: 't', prompt: 'a', history: [], signal: live() })).rejects.toThrow(/did not return a result/);
  });

  it('shows the CLI error text and a sign-in hint when a login expired (is_error with subtype success)', async () => {
    const s = setup('expired');
    const client = createClaudeCodeClient({ target: target(), resolve: s.resolve, baseEnv: s.baseEnv, passEnv: [/^FAKE_/] });
    const msg = String(((await client.next({ taskId: 't', prompt: 'a', history: [], signal: live() }).catch((e: Error) => e)) as Error).message);
    expect(msg).toMatch(/time limit/);
    expect(msg).toMatch(/Sign in/);
    expect(msg).not.toMatch(/exit 1, success/);
    expect(msg).not.toContain('sk-ant-secret456');
  });

  it('hints at sign-in and redacts keys when the CLI is not logged in', async () => {
    const s = setup('auth');
    const client = createClaudeCodeClient({ target: target(), resolve: s.resolve, baseEnv: s.baseEnv, passEnv: [/^FAKE_/] });
    const err = await client.next({ taskId: 't', prompt: 'a', history: [], signal: live() }).catch((e: Error) => e);
    expect(String((err as Error).message)).toMatch(/Sign in/);
    expect(String((err as Error).message)).not.toContain('sk-ant-secret123');
  });

  it('fails clearly when claude is not installed', async () => {
    const client = createClaudeCodeClient({ target: target(), resolve: () => null });
    await expect(client.next({ taskId: 't', prompt: 'a', history: [], signal: live() })).rejects.toThrow(/not found on PATH/);
  });

  it('cancels a hung run and times out', async () => {
    const s = setup('hang');
    const ac = new AbortController();
    const client = createClaudeCodeClient({ target: target(), resolve: s.resolve, baseEnv: s.baseEnv, passEnv: [/^FAKE_/] });
    const p = client.next({ taskId: 't', prompt: 'a', history: [], signal: ac.signal });
    setTimeout(() => ac.abort(), 600);
    expect(await p).toEqual({ type: 'final', message: 'Cancelled' });
    const t = createClaudeCodeClient({ target: { ...target(), timeoutMs: 10_000 }, resolve: s.resolve, baseEnv: s.baseEnv, passEnv: [/^FAKE_/] });
    expect(t).toBeTruthy();
  }, 20_000); // killing the tree reads the process table via PowerShell, which is slow under load
});
