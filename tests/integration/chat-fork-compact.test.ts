// Fork from here, side chats and auto/manual compaction, run through the real task runner, recorder and fork handler
// against fake `claude` and `agy` (Node scripts that log their arguments and stdin). No real CLI is run.
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createWorkspace, type Workspace } from '../../src/main/workspace';
import { createWorkspacePolicy, openWorkspaceRoot } from '../../src/main/fs-policy';
import { openDatabase } from '../../src/main/persistence/db';
import { createRecorder } from '../../src/main/agent/recorder';
import { createApprovalBroker } from '../../src/main/agent/runtime';
import { createTaskRunner } from '../../src/main/agent/tasks';
import { taskListHandlers } from '../../src/main/agent/handlers';
import { modelClientFor } from '../../src/main/providers/clients';
import type { Provider } from '../../src/shared/schemas/providers';
import type { TaskRun } from '../../src/shared/schemas/domain';
import { makeTempDir } from '../fixtures/temp-dirs';

// Both fakes: a summary job (the prompt contains COMPACT_PROMPT's first words) answers "SUMMARY: ...". Otherwise the
// reply says whether the prompt carried the earlier facts, so a test can read it back from the chat.
const FAKE_AGY = `
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ cli: 'agy', args }) + '\\n');
const p = args[args.indexOf('-p') + 1] || '';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const msg = p.includes('Summarize the conversation above') ? 'SUMMARY: the user picked the codename BLUEFIN.' : 'agy saw ' + (p.includes('BLUEFIN') ? 'BLUEFIN' : 'nothing') + (p.includes('SECOND-TURN') ? ' +second' : '');
out({ type: 'init', conversation_id: 'conv-1' });
out({ type: 'result', conversation_id: 'conv-1', status: 'SUCCESS', usage: { input_tokens: Number(process.env.FAKE_TOKENS || 1000), output_tokens: 10 }, response: JSON.stringify({ type: 'final', message: msg }) });
`;
const FAKE_CLAUDE = `
const fs = require('node:fs');
const args = process.argv.slice(2);
let stdin = '';
process.stdin.on('data', (d) => (stdin += d));
process.stdin.on('end', () => {
  fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ cli: 'claude', args, stdin }) + '\\n');
  const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
  if (process.env.FAKE_NO_RESUME === '1' && args.includes('--fork-session')) {
    out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'No conversation found with session ID' });
    process.exit(1);
  }
  const sid = args.includes('--fork-session') ? 'sess-forked' : 'sess-1';
  out({ type: 'system', subtype: 'init', session_id: sid });
  out({ type: 'assistant', session_id: sid, message: { content: [], usage: { input_tokens: Number(process.env.FAKE_TOKENS || 1000), cache_read_input_tokens: 0 } } });
  const msg = stdin.includes('Summarize the conversation above') ? 'SUMMARY: the user picked the codename BLUEFIN.' : 'claude saw ' + (stdin.includes('BLUEFIN') ? 'BLUEFIN' : 'nothing') + (stdin.includes('SECOND-TURN') ? ' +second' : '');
  out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, usage: { input_tokens: 5, output_tokens: 5 }, modelUsage: { 'claude-x': { contextWindow: 200000 } }, result: JSON.stringify({ type: 'final', message: msg }) });
});
`;

const saved = { FAKE_LOG: process.env['FAKE_LOG'], FAKE_TOKENS: process.env['FAKE_TOKENS'], FAKE_NO_RESUME: process.env['FAKE_NO_RESUME'] };
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) (v === undefined ? delete process.env[k] : (process.env[k] = v));
});

const base = { secretRefId: null, billing: 'quota', privacy: 'unknown', latencyMs: 'unknown', enabled: true, capabilities: {} as Provider['capabilities'], quotaNotice: null, createdAt: 0 } as const;
const CLAUDE: Provider = { ...base, id: '00000000-0000-4000-8000-0000000000c1', label: 'Claude CLI', kind: 'claude-code', target: JSON.stringify({ command: 'claude', loginTermsAcknowledged: true }) };
const AGY: Provider = { ...base, id: '00000000-0000-4000-8000-0000000000a1', label: 'Antigravity CLI', kind: 'agent-cli', target: JSON.stringify({ command: 'agy', mode: 'login', loginTermsAcknowledged: true }) };

async function setup(compaction = { auto: true, percent: 75 }) {
  const dir = makeTempDir(join(tmpdir(), 'orbyte-fc-'));
  writeFileSync(join(dir, 'agy.js'), FAKE_AGY);
  writeFileSync(join(dir, 'claude.js'), FAKE_CLAUDE);
  writeFileSync(join(dir, 'log.ndjson'), '');
  process.env['FAKE_LOG'] = join(dir, 'log.ndjson');
  const wsDir = makeTempDir(join(tmpdir(), 'orbyte-fc-ws-'));
  const ws: Workspace = createWorkspace(createWorkspacePolicy(await openWorkspaceRoot(wsDir)));
  const dbDir = makeTempDir(join(tmpdir(), 'orbyte-fc-db-'));
  const db = openDatabase({ file: join(dbDir, 'o.sqlite'), backupsDir: join(dbDir, 'b') }).db!;
  const recorder = createRecorder(db);
  const resolve = (kind: string) => () => ({ file: process.execPath, prefixArgs: [join(dir, kind === 'claude-code' ? 'claude.js' : 'agy.js')] });
  const runner = createTaskRunner({
    recorder,
    broker: createApprovalBroker(),
    provider: (id) => [CLAUDE, AGY].find((p) => p.id === id)!,
    workspace: () => ws,
    compaction: () => compaction,
    // Same shape as index.ts: a one-shot client (Claude Code isolated: no tools, no saved session).
    summarize: async (p, job) => {
      const client = await modelClientFor(p, { reveal: async () => 'unused', cwd: job.cwd, onRun: () => {}, isolated: true, lean: true, resolve: resolve(p.kind), passEnv: [/^FAKE_/] });
      const turn = (await client.next({ prompt: job.prompt, history: job.history, signal: job.signal })) as { message?: string };
      return turn.message ?? '';
    },
    clientFor: (prov, ctx) => modelClientFor(prov, { reveal: async () => 'unused', ...ctx, resolve: resolve(prov.kind), passEnv: [/^FAKE_/] }),
  });
  const lists = taskListHandlers(recorder, () => ws);
  const fork = (req: { taskId: string; upToEventId?: string; side?: boolean; quote?: string }) => lists['tasks:fork'](req) as TaskRun;
  const calls = () =>
    readFileSync(join(dir, 'log.ndjson'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { cli: 'agy' | 'claude'; args: string[]; stdin?: string });
  const promptOf = (c: { cli: string; args: string[]; stdin?: string }) => (c.cli === 'claude' ? c.stdin ?? '' : c.args[c.args.indexOf('-p') + 1] ?? '');
  const ofType = (taskId: string, type: string) => recorder.events(taskId).filter((e) => e.type === type);
  const payloads = (taskId: string, type: string) => ofType(taskId, type).map((e) => JSON.parse(e.redactedPayloadJson) as Record<string, unknown>);
  const replies = (taskId: string) => payloads(taskId, 'model.response').map((p) => p['message']);
  const turn = async (providerId: string, prompt: string, taskId?: string) => {
    const t = await runner.start({ providerId, prompt, ...(taskId ? { taskId } : {}) });
    await runner.settled(t.id);
    return t.id;
  };
  return { recorder, runner, fork, calls, promptOf, ofType, payloads, replies, turn };
}

describe.each([
  ['Claude Code', CLAUDE, 'claude'],
  ['Antigravity', AGY, 'agy'],
] as const)('%s', (_name, P, cli) => {
  it('auto-compacts when the last run crossed the threshold, and the next turn is seeded with the summary', async () => {
    const s = await setup({ auto: true, percent: 50 });
    // Over 50% of the window: Claude reports 150k of a 200k window; agy 900k of the 1M table size.
    process.env['FAKE_TOKENS'] = cli === 'claude' ? '150000' : '900000';
    const id = await s.turn(P.id, 'Our codename is BLUEFIN. Remember it.');
    expect(s.payloads(id, 'provider.run')[0]).toMatchObject({ [cli === 'claude' ? 'contextUsed' : 'inputUsed']: Number(process.env['FAKE_TOKENS']) });
    process.env['FAKE_TOKENS'] = '1000';
    await s.turn(P.id, 'What is the codename?', id);
    const compacted = s.payloads(id, 'context.compacted');
    expect(compacted).toHaveLength(1);
    expect(compacted[0]).toMatchObject({ covered: 2, summarized: 2, auto: true, kind: P.kind, summary: 'SUMMARY: the user picked the codename BLUEFIN.' });
    const all = s.calls().filter((c) => c.cli === cli);
    // run 1, the summary job, run 2
    expect(all).toHaveLength(3);
    expect(s.promptOf(all[1]!)).toContain('Summarize the conversation above');
    if (cli === 'claude') expect(all[1]!.args).toEqual(expect.arrayContaining(['--tools', '', '--no-session-persistence']));
    const seeded = s.promptOf(all[2]!);
    expect(seeded).toContain('Summary of the earlier conversation (2 messages, compacted');
    expect(seeded).not.toContain('Earlier, the user asked: Our codename');
    // The model's answer references the earlier content (carried by the summary).
    expect(s.replies(id).at(-1)).toContain('BLUEFIN');
    // Under the threshold now (nothing ran since… the last run reported 1000): no second compaction.
    await s.turn(P.id, 'Thanks', id);
    expect(s.payloads(id, 'context.compacted')).toHaveLength(1);
  }, 40_000);

  it('does not compact under the threshold or when auto-compact is off', async () => {
    const s = await setup({ auto: false, percent: 1 });
    process.env['FAKE_TOKENS'] = '190000';
    const id = await s.turn(P.id, 'Our codename is BLUEFIN.');
    await s.turn(P.id, 'And now?', id);
    expect(s.payloads(id, 'context.compacted')).toHaveLength(0);
    expect(s.calls().filter((c) => c.cli === cli)).toHaveLength(2);
  }, 30_000);

  it('"Compact now" summarizes on demand, and the following turn uses the summary', async () => {
    const s = await setup({ auto: false, percent: 75 });
    const id = await s.turn(P.id, 'Our codename is BLUEFIN.');
    await expect(s.runner.compact({ taskId: id, providerId: P.id })).resolves.toEqual({ compacted: true, messages: 2 });
    expect(s.payloads(id, 'context.compacted')[0]).toMatchObject({ auto: false, covered: 2 });
    // Nothing new since: a second compaction is a no-op.
    await expect(s.runner.compact({ taskId: id, providerId: P.id })).resolves.toEqual({ compacted: false, messages: 0 });
    await s.turn(P.id, 'Codename?', id);
    const last = s.calls().filter((c) => c.cli === cli).at(-1)!;
    expect(s.promptOf(last)).toContain('Summary of the earlier conversation');
  }, 30_000);

  it('Fork from here keeps only the messages up to the chosen one, and the fork’s first turn carries them', async () => {
    const s = await setup();
    const id = await s.turn(P.id, 'Our codename is BLUEFIN.');
    await s.turn(P.id, 'SECOND-TURN: also remember 42', id);
    const firstReply = s.ofType(id, 'model.response')[0]!;
    const f = s.fork({ taskId: id, upToEventId: firstReply.id });
    expect(f.title).toMatch(/^Fork of /);
    const created = s.payloads(f.id, 'fork.created')[0]!;
    expect(created).toMatchObject({ fromTaskId: id, upToEventId: firstReply.id, messages: 2, nativeSession: null, side: false });
    expect(s.replies(f.id)).toHaveLength(1);
    expect(s.ofType(f.id, 'user.message')).toHaveLength(0);
    await s.turn(P.id, 'What is the codename?', f.id);
    const last = s.calls().filter((c) => c.cli === cli).at(-1)!;
    expect(s.promptOf(last)).toContain('Earlier, the user asked: Our codename is BLUEFIN.');
    expect(s.promptOf(last)).not.toContain('SECOND-TURN');
    expect(s.replies(f.id).at(-1)).toBe(`${cli} saw BLUEFIN`);
    // The parent is untouched.
    expect(s.replies(id)).toHaveLength(2);
  }, 30_000);

  it('a side chat is its own record marked side, seeded with the parent conversation and the quote', async () => {
    const s = await setup();
    const id = await s.turn(P.id, 'Our codename is BLUEFIN.');
    const reply = s.ofType(id, 'model.response')[0]!;
    const side = s.fork({ taskId: id, upToEventId: reply.id, side: true, quote: 'quoted part of the answer' });
    expect(side.title).toMatch(/^Side chat: /);
    expect(s.payloads(side.id, 'chat.side')).toEqual([{ parentTaskId: id, quote: 'quoted part of the answer' }]);
    expect(s.payloads(side.id, 'fork.created')[0]).toMatchObject({ side: true, nativeSession: null });
    await s.turn(P.id, 'Side question: why that name?', side.id);
    const last = s.calls().filter((c) => c.cli === cli).at(-1)!;
    expect(s.promptOf(last)).toContain('This is a side chat');
    expect(s.promptOf(last)).toContain('quoted part of the answer');
    expect(s.promptOf(last)).toContain('BLUEFIN');
    expect(s.replies(id)).toHaveLength(1); // the main thread did not move
  }, 30_000);
});

describe('fork at the latest message of a Claude Code chat', () => {
  it('resumes the parent session with --fork-session and does not re-send the transcript', async () => {
    const s = await setup();
    const id = await s.turn(CLAUDE.id, 'Our codename is BLUEFIN.');
    const f = s.fork({ taskId: id });
    expect(s.payloads(f.id, 'fork.created')[0]).toMatchObject({ nativeSession: 'sess-1' });
    await s.turn(CLAUDE.id, 'Codename?', f.id);
    const last = s.calls().at(-1)!;
    expect(last.args).toEqual(expect.arrayContaining(['--resume', 'sess-1', '--fork-session']));
    expect(last.stdin).toContain('forked this conversation');
    expect(last.stdin).not.toContain('Earlier, the user asked');
    expect(s.ofType(f.id, 'fork.resumed')).toHaveLength(1);
    expect(s.payloads(f.id, 'provider.run').at(-1)).toMatchObject({ status: 'ok', conversationId: 'sess-forked' });
    // The second follow-up is seeded as usual (no resume of the parent again).
    await s.turn(CLAUDE.id, 'Again?', f.id);
    expect(s.calls().at(-1)!.args).not.toContain('--fork-session');
  }, 30_000);

  it('falls back to the seeded transcript when the parent session cannot be resumed', async () => {
    const s = await setup();
    const id = await s.turn(CLAUDE.id, 'Our codename is BLUEFIN.');
    const f = s.fork({ taskId: id });
    process.env['FAKE_NO_RESUME'] = '1';
    await s.turn(CLAUDE.id, 'Codename?', f.id);
    const two = s.calls().slice(-2);
    expect(two[0]!.args).toContain('--fork-session');
    expect(two[1]!.args).not.toContain('--resume');
    expect(two[1]!.stdin).toContain('Earlier, the user asked: Our codename is BLUEFIN.');
    expect(s.replies(f.id).at(-1)).toBe('claude saw BLUEFIN');
    // Only the successful retry is recorded as a run.
    expect(s.payloads(f.id, 'provider.run').slice(-1)).toMatchObject([{ status: 'ok' }]);
    expect(s.payloads(f.id, 'provider.run').filter((p) => p['status'] === 'failed')).toHaveLength(0);
  }, 30_000);

  it('switching to Antigravity in a fork seeds the transcript (never a Claude session)', async () => {
    const s = await setup();
    const id = await s.turn(CLAUDE.id, 'Our codename is BLUEFIN.');
    const f = s.fork({ taskId: id });
    await s.turn(AGY.id, 'Codename?', f.id);
    const agy = s.calls().at(-1)!;
    expect(agy.cli).toBe('agy');
    expect(s.promptOf(agy)).toContain('BLUEFIN');
    expect(s.payloads(f.id, 'provider.switched')[0]).toMatchObject({ fromKind: 'claude-code', toKind: 'agent-cli' });
    expect(s.replies(f.id).at(-1)).toBe('agy saw BLUEFIN');
  }, 30_000);
});
