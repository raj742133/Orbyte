// Reply extraction (the "Responded to greeting." bug), prompt layout, lean chat flags, switch handoff wording,
// agent to-do tools and board/to-do change events. No real CLI runs: the CLI is a fake Node script.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { extractTurn, createAgentCliClient } from '../../src/main/providers/agent-cli';
import { createClaudeCodeClient } from '../../src/main/providers/claude-code';
import { ClaudeCodeTarget, AgentCliTarget } from '../../src/shared/schemas/providers';
import { buildDigest, buildSwitchHandoff, isOrbyteOwn } from '../../src/main/context/injection';
import { conversationOf } from '../../src/main/agent/tasks';
import { createPreviewMcp, PREVIEW_MCP_TOOL_NAMES } from '../../src/main/preview-mcp';
import { createWorkspace } from '../../src/main/workspace';
import { createWorkspacePolicy, openWorkspaceRoot } from '../../src/main/fs-policy';
import { addTodoUnder, parseTodoSections } from '../../src/shared/todo-md';
import { pickTodo } from '../../src/main/todo-tools';
import { missionWorkers } from '../../src/main/mission/service';
import { makeTempDir } from '../fixtures/temp-dirs';

// The exact shape Claude Code 2.1.325 returned in the user's chat (recorded transcript): an answer, then a status envelope.
const MIXED =
  "I don't have context about what \"antigravity\" refers to in your project. It could be:\n\n- A team member\n- An API or service\n\nCould you clarify what antigravity is?\n\n```json\n{\"type\":\"final\",\"message\":\"Cannot complete task: unclear what 'antigravity' refers to. Requested clarification.\"}\n```";

describe('extractTurn', () => {
  it('shows the prose answer, not the third-person status line, when a reply mixes both', () => {
    const t = extractTurn(MIXED) as { type: string; message: string };
    expect(t.type).toBe('final');
    expect(t.message).toMatch(/^I don't have context/);
    expect(t.message).not.toContain('Cannot complete task');
    expect(t.message).not.toContain('```');
  });
  it('keeps the envelope message when the prose is only a short preamble, and keeps ops', () => {
    const t = extractTurn('Sure.\n{"type":"final","message":"Here is the full explanation of the build steps."}') as { message: string };
    expect(t.message).toBe('Here is the full explanation of the build steps.');
    const p = extractTurn('```json\n{"type":"patch","message":"Add a","ops":[{"path":"a.txt","search":"","replace":"x"}]}\n```') as { type: string; ops: unknown[] };
    expect(p.type).toBe('patch');
    expect(p.ops).toHaveLength(1);
  });
  it('treats plain text as a final answer; malformed JSON fails unless lenient (act mode)', () => {
    expect(extractTurn('Hi! How can I help?')).toEqual({ type: 'final', message: 'Hi! How can I help?' });
    expect(() => extractTurn('{"type":"final","message":"cut')).toThrow(/cut off|malformed/);
    expect(extractTurn('{ not json at all', { lenient: true })).toEqual({ type: 'final', message: '{ not json at all' });
  });
});

const FAKE = `
const fs = require('node:fs');
let stdin = '';
process.stdin.on('data', (d) => (stdin += d));
const done = () => {
  fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ args: process.argv.slice(2), stdin }) + '\\n');
  const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
  if (process.env.FAKE_KIND === 'agy') out({ event: 'result', result: { status: 'SUCCESS', response: process.env.FAKE_REPLY, conversation_id: 'c1' } });
  else out({ type: 'result', subtype: 'success', is_error: false, session_id: 's1', result: process.env.FAKE_REPLY });
};
if (process.env.FAKE_KIND === 'agy') done(); else process.stdin.on('end', done);
`;
function fake(kind: 'claude' | 'agy', reply: string) {
  const dir = makeTempDir(join(tmpdir(), 'orbyte-fix-'));
  const script = join(dir, 'fake.js');
  const log = join(dir, 'log.ndjson');
  writeFileSync(script, FAKE);
  writeFileSync(log, '');
  return {
    resolve: () => ({ file: process.execPath, prefixArgs: [script] }),
    baseEnv: { ...process.env, FAKE_LOG: log, FAKE_KIND: kind, FAKE_REPLY: reply },
    calls: () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { args: string[]; stdin: string }),
  };
}
const MCP = JSON.stringify({ mcpServers: { 'orbyte-preview': { type: 'http', url: 'http://127.0.0.1:1/mcp' } } });
const cc = (o: Partial<ClaudeCodeTarget> = {}) => ClaudeCodeTarget.parse({ command: 'claude', loginTermsAcknowledged: true, ...o });
const live = () => new AbortController().signal;

describe('Claude Code adapter: first-turn reply, prompt layout and lean chat turns', () => {
  it('returns the real answer of a mixed reply on the first turn after a switch', async () => {
    const f = fake('claude', MIXED);
    const c = createClaudeCodeClient({ target: cc(), resolve: f.resolve, baseEnv: f.baseEnv, passEnv: [/^FAKE_/] });
    const t = (await c.next({ taskId: 't', prompt: 'can you talk with antigravity?', history: ['## Handoff: this chat switched from Antigravity to Claude Code'], signal: live() })) as { message: string };
    expect(t.message).toMatch(/^I don't have context/);
    const stdin = f.calls()[0]!.stdin;
    // Context first, the user's message last.
    expect(stdin.indexOf('## Handoff')).toBeLessThan(stdin.indexOf("The user's message (reply to this):\ncan you talk with antigravity?"));
    expect(stdin.trimEnd().endsWith('can you talk with antigravity?')).toBe(true);
    expect(stdin).toContain('Antigravity');
  });
  it('lean propose turns cut built-in tools, skills and user MCP but keep Orbyte tools; act mode and lean off are unchanged', async () => {
    const f = fake('claude', '{"type":"final","message":"hi"}');
    await createClaudeCodeClient({ target: cc(), resolve: f.resolve, baseEnv: f.baseEnv, passEnv: [/^FAKE_/], mcpConfig: async () => MCP, lean: true }).next({ taskId: 'a', prompt: 'hi', history: [], signal: live() });
    await createClaudeCodeClient({ target: cc(), resolve: f.resolve, baseEnv: f.baseEnv, passEnv: [/^FAKE_/], mcpConfig: async () => MCP }).next({ taskId: 'b', prompt: 'hi', history: [], signal: live() });
    await createClaudeCodeClient({ target: cc({ agentMode: 'act' }), resolve: f.resolve, baseEnv: f.baseEnv, passEnv: [/^FAKE_/], mcpConfig: async () => MCP, lean: true }).next({ taskId: 'c', prompt: 'hi', history: [], signal: live() });
    const [lean, full, act] = f.calls();
    expect(lean!.args[lean!.args.indexOf('--tools') + 1]).toBe('Read,Glob,Grep');
    expect(lean!.args).toEqual(expect.arrayContaining(['--disable-slash-commands', '--strict-mcp-config', '--mcp-config', MCP]));
    expect(lean!.args[lean!.args.indexOf('--allowedTools') + 1]).toContain('mcp__orbyte-preview__todo_add');
    for (const a of [full!.args, act!.args]) {
      expect(a).not.toContain('--tools');
      expect(a).not.toContain('--disable-slash-commands');
    }
    // Act mode asks for a plain-text reply, not the JSON envelope that produced status lines.
    expect(act!.stdin).not.toContain('{"type":"final"');
    expect(act!.stdin).toContain('written directly to them');
  });
  it('act mode shows a plain reply that starts like JSON instead of failing', async () => {
    const f = fake('claude', '{curly} braces are how objects start in JS.');
    const t = await createClaudeCodeClient({ target: cc({ agentMode: 'act' }), resolve: f.resolve, baseEnv: f.baseEnv, passEnv: [/^FAKE_/], mcpConfig: async () => MCP }).next({ taskId: 'a', prompt: 'x', history: [], signal: live() });
    expect(t).toEqual({ type: 'final', message: '{curly} braces are how objects start in JS.' });
  });
});

describe('Antigravity adapter', () => {
  it('passes --disable-slash-commands only in lean mode and puts the user message last', async () => {
    const f = fake('agy', '{"type":"final","message":"ok"}');
    const target = AgentCliTarget.parse({ command: 'agy', mode: 'login', loginTermsAcknowledged: true });
    await createAgentCliClient({ target, resolve: f.resolve, baseEnv: f.baseEnv, passEnv: [/^FAKE_/], lean: true }).next({ taskId: 'a', prompt: 'hello there', history: ['ctx'], signal: live() });
    await createAgentCliClient({ target, resolve: f.resolve, baseEnv: f.baseEnv, passEnv: [/^FAKE_/] }).next({ taskId: 'b', prompt: 'hello there', history: [], signal: live() });
    const [lean, full] = f.calls();
    expect(lean!.args).toContain('--disable-slash-commands');
    expect(full!.args).not.toContain('--disable-slash-commands');
    const prompt = lean!.args[lean!.args.indexOf('-p') + 1]!;
    expect(prompt.trimEnd().endsWith('hello there')).toBe(true);
  });
});

describe('switch handoff and conversation seed', () => {
  const ev = (type: string, payload: unknown, summary = '') => ({ type, summary, redactedPayloadJson: JSON.stringify(payload) });
  const events = [
    ev('task.created', { prompt: 'hi' }),
    ev('provider.run', { kind: 'agent-cli', status: 'ok' }, 'Antigravity CLI run ok in 1.0s'),
    ev('model.response', { type: 'final', message: 'Hello from agy' }),
    ev('agent.direct-edit', { paths: ['.orbyte/context/local/HANDOFF.md', 'src/a.ts'] }),
  ];
  it('tells the new agent who the other agent is, and can leave out turns already in the seed', () => {
    const full = buildSwitchHandoff({ taskId: 't', title: 'yo', status: 'completed', events, fromKind: 'agent-cli', toKind: 'claude-code' });
    expect(full).toMatch(/You are Claude Code; the earlier turns were answered by Antigravity, the other agent in this chat\. You cannot message Antigravity directly/);
    expect(full).toContain('Recent turns');
    expect(full).not.toContain('.orbyte/context/local');
    expect(full).toContain('src/a.ts');
    const lean = buildSwitchHandoff({ taskId: 't', title: 'yo', status: 'completed', events, fromKind: 'agent-cli', toKind: 'claude-code', turns: false });
    expect(lean).not.toContain('Recent turns');
  });
  it('labels replies of the other agent by name and drops Orbyte-own files', () => {
    const seed = conversationOf(events, 'claude-code');
    expect(seed).toContain('Earlier, Antigravity (the other agent in this chat) replied: Hello from agy');
    expect(seed.join('\n')).not.toContain('.orbyte/context');
    expect(conversationOf(events, 'agent-cli')).toContain('Earlier, you replied: Hello from agy');
    expect(isOrbyteOwn('.orbyte\\context\\local\\.HANDOFF.md.tmp')).toBe(true);
  });
  it('a handoff-only digest does not claim project memory follows', () => {
    const d = buildDigest({ project: null, state: null, decisions: null, handoff: { text: '## Handoff', from: 'x' } });
    expect(d.text).not.toContain('Project memory follows');
    expect(d.text).toContain('## Handoff');
  });
});

describe('TODO.md helpers', () => {
  it('adds under a named list, creating the heading when missing', () => {
    const a = addTodoUnder('# To-do\n\n- [ ] one\n\n## Release\n\n- [ ] tag\n\nNotes here\n', 'ship notes', 'release');
    expect(a).toBe('# To-do\n\n- [ ] one\n\n## Release\n\n- [ ] tag\n- [ ] ship notes\n\nNotes here\n');
    expect(parseTodoSections(a).find((t) => t.title === 'ship notes')?.list).toBe('Release');
    expect(addTodoUnder('', 'x', 'Later')).toBe('# To-do\n\n## Later\n\n- [ ] x\n');
    expect(addTodoUnder('', 'x')).toBe('# To-do\n\n- [ ] x\n');
  });
  it('picks by id, exact text or a unique substring, and refuses ambiguity', () => {
    const items = [{ id: 't0', title: 'Ship the release notes', done: false }, { id: 't1', title: 'Ship the app', done: false }, { id: 't2', title: 'Old', done: true }];
    expect(pickTodo(items, { id: 't1' })).toBe(1);
    expect(pickTodo(items, { text: 'release notes' })).toBe(0);
    expect(pickTodo(items, { text: 'ship' })).toMatch(/matches 2/);
    expect(pickTodo(items, { text: 'nothing' })).toMatch(/No open/);
  });
});

let mcp: ReturnType<typeof createPreviewMcp> | null = null;
afterEach(() => {
  mcp?.stop();
  mcp = null;
});
async function boot(canWrite = true) {
  const dir = makeTempDir(join(tmpdir(), 'orbyte-todo-'));
  mkdirSync(join(dir, 'drawings'));
  writeFileSync(join(dir, 'TODO.md'), '# To-do\n\n- [ ] Write docs\n');
  const ws = createWorkspace(createWorkspacePolicy(await openWorkspaceRoot(dir)));
  const changed: Array<{ kind: string; path: string }> = [];
  mcp = createPreviewMcp({ tools: () => null, canWrite: () => canWrite, boards: () => ws, todos: () => ws, changed: (e) => changed.push(e) });
  const cfg = JSON.parse(await mcp.config()).mcpServers['orbyte-preview'] as { url: string; headers: { Authorization: string } };
  const rpc = async (body: unknown) => (await (await fetch(cfg.url, { method: 'POST', headers: { 'content-type': 'application/json', Authorization: cfg.headers.Authorization }, body: JSON.stringify(body) })).json()) as { result: { content: { text: string }[]; isError: boolean; tools: { name: string }[] } };
  const call = async (name: string, args: unknown) => (await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).result;
  const list = async () => (await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).result.tools.map((t) => t.name);
  return { dir, call, list, changed };
}

describe('agent to-do tools and change events', () => {
  it('lists, adds (no approval needed) and completes through TODO.md, and emits a change event per write', async () => {
    const b = await boot();
    expect(await b.list()).toEqual(expect.arrayContaining(['todo_list', 'todo_add', 'todo_complete']));
    expect(PREVIEW_MCP_TOOL_NAMES).toContain('mcp__orbyte-preview__todo_add');
    expect(PREVIEW_MCP_TOOL_NAMES).not.toContain('mcp__orbyte-preview__todo_complete'); // goes through the approval prompt
    const add = await b.call('todo_add', { text: 'ship the release notes' });
    expect(add.isError).toBe(false);
    expect(readFileSync(join(b.dir, 'TODO.md'), 'utf8')).toBe('# To-do\n\n- [ ] Write docs\n- [ ] ship the release notes\n');
    expect((await b.call('todo_add', { text: 'Ship the release notes' })).isError).toBe(true); // duplicate
    expect((await b.call('todo_list', {})).content[0]!.text).toContain('t1 [ ] ship the release notes');
    const done = await b.call('todo_complete', { text: 'release notes' });
    expect(done.content[0]!.text).toContain('Marked "ship the release notes" as done');
    expect(readFileSync(join(b.dir, 'TODO.md'), 'utf8')).toContain('- [x] ship the release notes');
    expect(b.changed).toEqual([{ kind: 'todos', path: 'TODO.md' }, { kind: 'todos', path: 'TODO.md' }]);
  });
  it('rejects bad arguments and refuses writes in safe mode', async () => {
    const b = await boot();
    expect((await b.call('todo_add', { text: 'a\nb' })).isError).toBe(true);
    expect((await b.call('todo_complete', { id: 't0', text: 'x' })).isError).toBe(true);
    expect((await b.call('todo_add', { text: 'x', extra: 1 })).isError).toBe(true);
    const s = await boot(false);
    expect((await s.call('todo_add', { text: 'x' })).content[0]!.text).toMatch(/safe mode/);
    expect(s.changed).toEqual([]);
  });
  it('draw_flow emits a board change event for the board it wrote', async () => {
    const b = await boot();
    const r = await b.call('draw_flow', { path: 'drawings/flow.excalidraw', mermaid: 'flowchart TD; A[Start] --> B[End]' });
    expect(r.isError).toBe(false);
    expect(b.changed).toEqual([{ kind: 'board', path: 'drawings/flow.excalidraw' }]);
  });
});

describe('mission workers', () => {
  const node = (ownedPaths: string[]) => ({ ownedPaths });
  it('runs two at once only for routed plans whose steps all own paths', () => {
    expect(missionWorkers({ routing: { mode: 'by-area' }, nodes: [node(['web/']), node(['api/'])] })).toBe(2);
    expect(missionWorkers({ routing: { mode: 'off' }, nodes: [node(['web/']), node(['api/'])] })).toBe(1);
    expect(missionWorkers({ nodes: [node(['web/']), node(['api/'])] })).toBe(1);
    expect(missionWorkers({ routing: { mode: 'by-area' }, nodes: [node(['web/']), node([])] })).toBe(1);
  });
});
