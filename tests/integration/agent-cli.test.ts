// Antigravity CLI adapter against a fake `agy` (a Node script). The real CLI was never run; these tests pin
// Orbyte's own behaviour: argv, child env per auth mode, stream-json parsing, continuity, errors, cancel, timeout.
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createAgentCliClient, extractTurn, type RunReport } from '../../src/main/providers/agent-cli';
import { AgentCliTarget, ProviderInput, parseAgentCliTarget } from '../../src/shared/schemas/providers';
import { makeTempDir } from '../fixtures/temp-dirs';

// The fake records argv and the auth-related env to a file, then behaves per FAKE_AGY.
const FAKE = `
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ args, env: {
  GEMINI_API_KEY: process.env.GEMINI_API_KEY ?? null, GOOGLE_API_KEY: process.env.GOOGLE_API_KEY ?? null,
  AGY_ADC_AUTH: process.env.AGY_ADC_AUTH ?? null, ORBYTE_X: process.env.ORBYTE_X ?? null } }) + '\\n');
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const mode = process.env.FAKE_AGY;
const cid = args.includes('--conversation') ? args[args.indexOf('--conversation') + 1] : 'conv-1';
if (mode === 'ok') {
  out({ type: 'init', conversation_id: cid });
  process.stdout.write('not json diagnostics\\n');
  out({ type: 'step_update', conversation_id: cid });
  out({ type: 'result', conversation_id: cid, status: 'SUCCESS', response: '\`\`\`json\\n{"type":"final","message":"hi"}\\n\`\`\`' });
} else if (mode === 'real') {
  // Shape captured from agy 1.5.3: the payload is nested under a key named after the event.
  out({ event: 'init', conversation_id: cid, init: { cwd: 'x' } });
  out({ event: 'step_update', step_update: { conversation_id: cid, step_index: 1, state: 'ACTIVE', text_delta: 'x' } });
  out({ event: 'result', result: { conversation_id: cid, status: 'SUCCESS', response: '{"type":"final","message":"real"}\\n' } });
} else if (mode === 'open') {
  out({ type: 'result', conversation_id: cid, status: 'SUCCESS', response: JSON.stringify({ type: 'final', message: 'The toolbar is rendered in EditorPane.\\n[[open:src/EditorPane.tsx#L10-20]]\\n[[open:../../etc/passwd]]' }) });
} else if (mode === 'point') {
  out({ type: 'result', conversation_id: cid, status: 'SUCCESS', response: JSON.stringify({ type: 'final', message: 'The Board is the tab at the top right.\\n[[point:board-tab|Open boards here]]\\n[[point:not-a-target]] [[point:settings-button]]' }) });
} else if (mode === 'empty') {
  out({ type: 'result', conversation_id: cid, status: 'SUCCESS', response: '   ' });
} else if (mode === 'auth') {
  process.stderr.write('Error: authentication required. key=' + (process.env.GEMINI_API_KEY ?? '') + '\\n');
  process.exit(1);
} else if (mode === 'error') {
  out({ type: 'result', status: 'ERROR', error: 'boom' });
} else if (mode === 'flood') {
  const big = 'x'.repeat(65536);
  const t = setInterval(() => process.stdout.write(big + '\\n'), 1);
} else if (mode === 'hang') {
  out({ type: 'init', conversation_id: cid });
  setInterval(() => {}, 1000);
}
`;

function setup(mode: string) {
  const dir = makeTempDir(join(tmpdir(), 'orbyte-agy-'));
  const script = join(dir, 'fake-agy.js');
  const log = join(dir, 'log.ndjson');
  writeFileSync(script, FAKE);
  writeFileSync(log, '');
  const baseEnv = { ...process.env, FAKE_AGY: mode, FAKE_LOG: log, GOOGLE_API_KEY: 'ambient', GEMINI_API_KEY: 'ambient', ORBYTE_X: 'leak' };
  const calls = () =>
    readFileSync(log, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l: string) => JSON.parse(l)) as Array<{ args: string[]; env: Record<string, string | null> }>;
  return { resolve: () => ({ file: process.execPath, prefixArgs: [script] }), baseEnv, calls };
}

const target = (o: Partial<AgentCliTarget> = {}): AgentCliTarget =>
  AgentCliTarget.parse({ command: 'agy', mode: 'login', loginTermsAcknowledged: true, ...o });
const live = () => new AbortController().signal;

describe('AgentCliTarget schema', () => {
  it('requires the terms acknowledgement for login mode', () => {
    expect(parseAgentCliTarget(JSON.stringify({ command: 'agy', mode: 'login' })).ok).toBe(false);
    expect(parseAgentCliTarget(JSON.stringify({ command: 'agy', mode: 'login', loginTermsAcknowledged: true })).ok).toBe(true);
  });
  it('rejects an executable path, a flag-like model and unknown keys', () => {
    expect(parseAgentCliTarget(JSON.stringify({ command: 'C:\\evil.exe', mode: 'adc' })).ok).toBe(false);
    expect(parseAgentCliTarget(JSON.stringify({ command: 'agy', mode: 'adc', model: '--dangerously-skip-permissions' })).ok).toBe(false);
    expect(parseAgentCliTarget(JSON.stringify({ command: 'agy', mode: 'adc', extra: 1 })).ok).toBe(false);
    expect(parseAgentCliTarget('not json').ok).toBe(false);
  });
  it('requires a stored secret for api-key mode', () => {
    const t = JSON.stringify({ command: 'agy', mode: 'api-key' });
    expect(ProviderInput.safeParse({ label: 'A', kind: 'agent-cli', target: t }).success).toBe(false);
    expect(ProviderInput.safeParse({ label: 'A', kind: 'agent-cli', target: t, secretRefId: '00000000-0000-4000-8000-0000000000aa' }).success).toBe(true);
  });
});

describe('empty reply and prompt', () => {
  it('fails an empty reply instead of reporting a finished task', async () => {
    const s = setup('empty');
    const runs: RunReport[] = [];
    const client = createAgentCliClient({ target: target(), resolve: s.resolve, baseEnv: s.baseEnv, passEnv: [/^FAKE_/], onRun: (r) => runs.push(r) });
    await expect(client.next({ taskId: 't1', prompt: 'build a page', history: [], signal: live() })).rejects.toThrow(/empty reply/);
    expect(runs[0]?.status).toBe('failed');
  });
  it('tells the model how to create files and lists the project root', async () => {
    const s = setup('ok');
    const cwd = makeTempDir(join(tmpdir(), 'orbyte-ws-'));
    writeFileSync(join(cwd, 'readme.md'), 'x');
    const client = createAgentCliClient({ target: target(), resolve: s.resolve, baseEnv: s.baseEnv, passEnv: [/^FAKE_/], cwd });
    await client.next({ taskId: 't2', prompt: 'build a page', history: [], signal: live() });
    const text = s.calls()[0]!.args[s.calls()[0]!.args.indexOf('-p') + 1]!;
    expect(text).toMatch(/empty "search"/);
    expect(text).toMatch(/Project root contains: readme\.md/);
  });
});

describe('attachment directories', () => {
  it('passes each attachment directory to agy with --add-dir, and nothing when there are none', async () => {
    const s = setup('ok');
    const withDirs = createAgentCliClient({ target: target(), resolve: s.resolve, baseEnv: s.baseEnv, passEnv: [/^FAKE_/], addDirs: ['/tmp/att-1', '/tmp/att-2'] });
    await withDirs.next({ taskId: 'ta', prompt: 'look', history: [], signal: live() });
    const a = s.calls()[0]!.args;
    expect(a.filter((x) => x === '--add-dir')).toHaveLength(2);
    expect(a[a.indexOf('--add-dir') + 1]).toBe('/tmp/att-1');
    const s2 = setup('ok');
    const none = createAgentCliClient({ target: target(), resolve: s2.resolve, baseEnv: s2.baseEnv, passEnv: [/^FAKE_/] });
    await none.next({ taskId: 'tb', prompt: 'look', history: [], signal: live() });
    expect(s2.calls()[0]!.args).not.toContain('--add-dir');
  });
});

describe('extractTurn', () => {
  it('reads fenced JSON, embedded JSON, and falls back to a final message', () => {
    expect(extractTurn('```json\n{"type":"final","message":"a"}\n```')).toEqual({ type: 'final', message: 'a' });
    expect(extractTurn('Sure! {"type":"final","message":"b"} done')).toEqual({ type: 'final', message: 'b' });
    expect(extractTurn('plain words')).toEqual({ type: 'final', message: 'plain words' });
    expect(() => extractTurn('{"type":"patch","ops":[{"path":"a"')).toThrow(/malformed/);
  });
});

describe('createAgentCliClient with the real agy event shape', () => {
  it('reads the nested result and conversation id', async () => {
    const f = setup('real');
    const runs: RunReport[] = [];
    const c = createAgentCliClient({ target: target(), resolve: f.resolve, baseEnv: f.baseEnv, passEnv: [/^FAKE_/], onRun: (r) => runs.push(r) });
    expect(await c.next({ taskId: 't9', prompt: 'x', history: [], signal: live() })).toEqual({ type: 'final', message: 'real' });
    expect(runs[0]).toMatchObject({ status: 'ok', conversationId: 'conv-1' });
  });

  it('reports each step_update as a short live step', async () => {
    const f = setup('real');
    const steps: Array<{ taskId: string | undefined; text: string }> = [];
    const c = createAgentCliClient({ target: target(), resolve: f.resolve, baseEnv: f.baseEnv, passEnv: [/^FAKE_/], onStep: (s) => steps.push(s) });
    await c.next({ taskId: 't9', prompt: 'x', history: [], signal: live() });
    expect(steps).toEqual([{ taskId: 't9', text: 'Step 1 (active)' }]);
  });
});

describe('createAgentCliClient', () => {
  it('login mode: strips ambient keys and app vars, never passes permission flags, keeps conversation per task', async () => {
    const f = setup('ok');
    const runs: RunReport[] = [];
    const c = createAgentCliClient({ target: target({ model: 'gemini-x' }), resolve: f.resolve, baseEnv: f.baseEnv, passEnv: [/^FAKE_/], onRun: (r) => runs.push(r) });
    expect(await c.next({ taskId: 't1', prompt: 'do it', history: [], signal: live() })).toEqual({ type: 'final', message: 'hi' });
    await c.next({ taskId: 't1', prompt: 'do it', history: ['Applied x'], signal: live() });
    const [a, b] = f.calls();
    expect(a!.env).toEqual({ GEMINI_API_KEY: null, GOOGLE_API_KEY: null, AGY_ADC_AUTH: null, ORBYTE_X: null });
    expect(a!.args).toEqual(expect.arrayContaining(['-p', '--output-format', 'stream-json', '--model', 'gemini-x']));
    expect(a!.args).not.toContain('--conversation');
    for (const call of [a!, b!]) {
      for (const flag of ['--dangerously-skip-permissions', '--mode', '--sandbox']) expect(call.args).not.toContain(flag);
    }
    expect(b!.args.slice(b!.args.indexOf('--conversation'), b!.args.indexOf('--conversation') + 2)).toEqual(['--conversation', 'conv-1']);
    expect(b!.args[b!.args.indexOf('-p') + 1]).toContain('Applied x');
    expect(runs.map((r) => [r.status, r.conversationId, r.mode])).toEqual([
      ['ok', 'conv-1', 'login'],
      ['ok', 'conv-1', 'login'],
    ]);
  });

  it('passes --effort, except for slugs that already encode the effort', async () => {
    for (const [model, expectEffort] of [['gemini-x', true], ['gemini-4-hydrogen', true], ['gemini-4-hydrogen-xhigh', false], ['gemini-4-hydrogen-medium', false], ['gemini-3.8-flash-low', false], ['gpt-oss-high', false]] as const) {
      const f = setup('ok');
      const c = createAgentCliClient({ target: target({ model }), effort: 'high', resolve: f.resolve, baseEnv: f.baseEnv, passEnv: [/^FAKE_/], onRun: () => undefined });
      await c.next({ taskId: 't1', prompt: 'do it', history: [], signal: live() });
      expect(f.calls()[0]!.args.includes('--effort')).toBe(expectEffort);
    }
  });
  it('api-key mode passes only the stored key; adc mode sets AGY_ADC_AUTH', async () => {
    const f = setup('ok');
    await createAgentCliClient({ target: target({ mode: 'api-key' }), apiKey: () => 'stored-key', resolve: f.resolve, baseEnv: f.baseEnv, passEnv: [/^FAKE_/] }).next({ prompt: 'p', history: [], signal: live() });
    await createAgentCliClient({ target: target({ mode: 'adc' }), resolve: f.resolve, baseEnv: f.baseEnv, passEnv: [/^FAKE_/] }).next({ prompt: 'p', history: [], signal: live() });
    const [k, adc] = f.calls();
    expect(k!.env).toMatchObject({ GEMINI_API_KEY: 'stored-key', GOOGLE_API_KEY: null, AGY_ADC_AUTH: null });
    expect(adc!.env).toMatchObject({ GEMINI_API_KEY: null, GOOGLE_API_KEY: null, AGY_ADC_AUTH: 'true' });
  });

  it('api-key mode without a stored key fails before spawning', async () => {
    const f = setup('ok');
    await expect(createAgentCliClient({ target: target({ mode: 'api-key' }), apiKey: () => undefined, resolve: f.resolve, baseEnv: f.baseEnv, passEnv: [/^FAKE_/] }).next({ prompt: 'p', history: [], signal: live() })).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
    expect(f.calls()).toHaveLength(0);
  });

  it('reports a missing CLI', async () => {
    await expect(createAgentCliClient({ target: target(), resolve: () => null }).next({ prompt: 'p', history: [], signal: live() })).rejects.toThrow(/not found on PATH/);
  });

  it('auth failure gives a sign-in hint and redacts the key from stderr', async () => {
    const f = setup('auth');
    const err = await createAgentCliClient({ target: target({ mode: 'api-key' }), apiKey: () => 'sekrit-123', resolve: f.resolve, baseEnv: f.baseEnv, passEnv: [/^FAKE_/] })
      .next({ prompt: 'p', history: [], signal: live() })
      .catch((e: Error) => e);
    expect((err as Error).message).toMatch(/not signed in/);
    expect((err as Error).message).not.toContain('sekrit-123');
    expect((err as Error).message).toContain('[redacted]');
  });

  it('an error result fails even with exit 0', async () => {
    const f = setup('error');
    await expect(createAgentCliClient({ target: target(), resolve: f.resolve, baseEnv: f.baseEnv, passEnv: [/^FAKE_/] }).next({ prompt: 'p', history: [], signal: live() })).rejects.toThrow(/status ERROR/);
  });

  it('rejects an oversized prompt', async () => {
    const f = setup('ok');
    await expect(createAgentCliClient({ target: target(), resolve: f.resolve, baseEnv: f.baseEnv, passEnv: [/^FAKE_/] }).next({ prompt: 'x'.repeat(30_000), history: [], signal: live() })).rejects.toMatchObject({ code: 'TOO_LARGE' });
  });

  it('cancellation kills the process and returns Cancelled', async () => {
    const f = setup('hang');
    const ac = new AbortController();
    const runs: RunReport[] = [];
    const p = createAgentCliClient({ target: target(), resolve: f.resolve, baseEnv: f.baseEnv, passEnv: [/^FAKE_/], onRun: (r) => runs.push(r) }).next({ prompt: 'p', history: [], signal: ac.signal });
    setTimeout(() => ac.abort(), 500);
    expect(await p).toEqual({ type: 'final', message: 'Cancelled' });
    expect(runs[0]?.status).toBe('cancelled');
  }, 20_000);

  it('times out', async () => {
    const f = setup('hang');
    const t = { ...target(), timeoutMs: 800 }; // below the schema minimum, set directly for the test
    await expect(createAgentCliClient({ target: t, resolve: f.resolve, baseEnv: f.baseEnv, passEnv: [/^FAKE_/] }).next({ prompt: 'p', history: [], signal: live() })).rejects.toThrow(/timed out/);
  }, 20_000);

  it('stops on runaway output', async () => {
    const f = setup('flood');
    await expect(createAgentCliClient({ target: target(), resolve: f.resolve, baseEnv: f.baseEnv, passEnv: [/^FAKE_/] }).next({ prompt: 'p', history: [], signal: live() })).rejects.toThrow(/too much output/);
  }, 30_000);
});

describe('board and to-do requests on Antigravity (no per-run MCP in agy print mode)', () => {
  it('asks for a TODO.md patch and tells the user the tools work with Claude Code', async () => {
    const f = setup('ok');
    const turn = (await createAgentCliClient({ target: target(), resolve: f.resolve, baseEnv: f.baseEnv, passEnv: [/^FAKE_/] }).next({ prompt: "add 'x' to my to-do", history: [], signal: live() })) as { message: string };
    const text = f.calls()[0]!.args[f.calls()[0]!.args.indexOf('-p') + 1]!;
    expect(text).toMatch(/TODO\.md in the project root/);
    expect(text).not.toMatch(/mcp/i);
    expect(turn.message).toMatch(/^hi\n\nNote: Board and to-do tools work with Claude Code/);
  });
  it('code-location answers: asks for [[open:...]] markers, strips them and hands them to main (unvalidated)', async () => {
    const f = setup('open');
    const refs: unknown[] = [];
    const turn = (await createAgentCliClient({ target: target(), resolve: f.resolve, baseEnv: f.baseEnv, passEnv: [/^FAKE_/], onOpenFile: (r) => refs.push(r) }).next({ prompt: 'where is the code of the toolbar of this tab', history: [], signal: live() })) as { message: string };
    const text = f.calls()[0]!.args[f.calls()[0]!.args.indexOf('-p') + 1]!;
    expect(text).toMatch(/\[\[open:relative\/path#L<start>-<end>\]\]/);
    expect(turn.message).toBe('The toolbar is rendered in EditorPane.');
    expect(turn.message).not.toMatch(/Note: Board/);
    // Main validates each one (openFileForAgent refuses the `..` path); the adapter only parses.
    expect(refs).toEqual([{ path: 'src/EditorPane.tsx', startLine: 10, endLine: 20 }, { path: '../../etc/passwd' }]);
  });
  it('app-location answers: asks for [[point:id]] markers, strips them and hands main only registry ids', async () => {
    const f = setup('point');
    const points: unknown[] = [];
    const turn = (await createAgentCliClient({ target: target(), resolve: f.resolve, baseEnv: f.baseEnv, passEnv: [/^FAKE_/], onPointAt: (p) => points.push(p) }).next({ prompt: 'where is the board in orbyte?', history: [], signal: live() })) as { message: string };
    const text = f.calls()[0]!.args[f.calls()[0]!.args.indexOf('-p') + 1]!;
    expect(text).toMatch(/\[\[point:<id>\]\]/);
    expect(text).toContain('board-tab');
    expect(turn.message).toBe('The Board is the tab at the top right.');
    // Unknown ids are dropped; only the first valid marker is acted on (one pointer at a time).
    expect(points).toEqual([{ target: 'board-tab', label: 'Open boards here' }]);
  });
  it('adds nothing to other requests', async () => {
    const f = setup('ok');
    const turn = (await createAgentCliClient({ target: target(), resolve: f.resolve, baseEnv: f.baseEnv, passEnv: [/^FAKE_/] }).next({ prompt: 'fix the dashboard keyboard handler', history: [], signal: live() })) as { message: string };
    expect(f.calls()[0]!.args.join(' ')).not.toMatch(/TODO\.md/);
    expect(turn.message).toBe('hi');
  });
});
