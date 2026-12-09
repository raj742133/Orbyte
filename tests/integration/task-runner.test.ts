// Task runner wiring: provider -> client -> runtime -> recorder, against a fake `agy` (a Node script).
// The real CLI was never run. These tests pin Orbyte's behaviour: provider.run event, cancel, one run at a time,
// and the failures that must not create a task.
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createWorkspace } from '../../src/main/workspace';
import { createWorkspacePolicy, openWorkspaceRoot } from '../../src/main/fs-policy';
import { openDatabase } from '../../src/main/persistence/db';
import { createRecorder } from '../../src/main/agent/recorder';
import { createApprovalBroker } from '../../src/main/agent/runtime';
import { createTaskRunner } from '../../src/main/agent/tasks';
import { modelClientFor } from '../../src/main/providers/clients';
import { createLimiter, type Limiter } from '../../src/main/limiter';
import type { Workspace } from '../../src/main/workspace';
import type { Provider } from '../../src/shared/schemas/providers';
import { makeTempDir } from '../fixtures/temp-dirs';

const FAKE = `
const fs = require('node:fs');
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
if (process.env.FAKE_AGY === 'todo') {
  const again = process.argv.includes('--conversation');
  const turn = again ? { type: 'final', message: 'added' } : { type: 'patch', message: 'adding', ops: [{ path: 'TODO.md', search: '', replace: '- [ ] x\\n' }] };
  out({ type: 'result', conversation_id: 'conv-9', status: 'SUCCESS', response: JSON.stringify(turn) });
} else if (process.env.FAKE_AGY === 'ok') {
  out({ type: 'init', conversation_id: 'conv-9' });
  out({ type: 'result', conversation_id: 'conv-9', status: 'SUCCESS', response: '{"type":"final","message":"done"}' });
} else {
  out({ type: 'init', conversation_id: 'conv-9' });
  setInterval(() => {}, 1000);
}
`;

const saved = { FAKE_AGY: process.env['FAKE_AGY'], FAKE_LOG: process.env['FAKE_LOG'] };
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) (v === undefined ? delete process.env[k] : (process.env[k] = v));
});

const provider = (o: Partial<Provider> = {}): Provider => ({
  id: '00000000-0000-4000-8000-0000000000a1',
  label: 'Antigravity CLI',
  kind: 'agent-cli',
  target: JSON.stringify({ command: 'agy', mode: 'login', loginTermsAcknowledged: true }),
  secretRefId: null,
  billing: 'quota',
  privacy: 'unknown',
  latencyMs: 'unknown',
  enabled: true,
  capabilities: {} as Provider['capabilities'],
  quotaNotice: null,
  createdAt: 0,
  ...o,
});

async function setup(mode: 'ok' | 'hang' | 'todo', opts: { p?: Provider; noWorkspace?: boolean; limiter?: Limiter; confirm?: (root: string) => Promise<boolean>; onPatchesApplied?: (e: { root: string; paths: string[] }) => void } = {}) {
  const dir = makeTempDir(join(tmpdir(), 'orbyte-runner-'));
  const script = join(dir, 'fake-agy.js');
  writeFileSync(script, FAKE);
  writeFileSync(join(dir, 'log.ndjson'), '');
  process.env['FAKE_AGY'] = mode;
  process.env['FAKE_LOG'] = join(dir, 'log.ndjson');
  const wsDir = makeTempDir(join(tmpdir(), 'orbyte-runner-ws-'));
  const ws: Workspace = createWorkspace(createWorkspacePolicy(await openWorkspaceRoot(wsDir)));
  const dbDir = makeTempDir(join(tmpdir(), 'orbyte-runner-db-'));
  const recorder = createRecorder(openDatabase({ file: join(dbDir, 'o.sqlite'), backupsDir: join(dbDir, 'b') }).db!);
  const p = opts.p ?? provider();
  const broker = createApprovalBroker();
  const runner = createTaskRunner({
    recorder,
    broker,
    ...(opts.onPatchesApplied ? { onPatchesApplied: opts.onPatchesApplied } : {}),
    provider: () => p,
    workspace: () => (opts.noWorkspace ? null : ws),
    confirmWorkspace: opts.confirm,
    limiter: opts.limiter,
    clientFor: (prov, ctx) =>
      modelClientFor(prov, { reveal: async () => 'unused', ...ctx, resolve: () => ({ file: process.execPath, prefixArgs: [script] }), passEnv: [/^FAKE_/] }),
  });
  return { recorder, runner, p, broker, ws };
}

const req = (p: Provider) => ({ providerId: p.id, prompt: 'say done' });

describe('task runner', () => {
  it('runs a task to completion and records a provider.run event', async () => {
    const s = await setup('ok');
    const task = await s.runner.start(req(s.p));
    expect(s.runner.count).toBe(1);
    await s.runner.settled(task.id);
    expect(s.runner.count).toBe(0);
    expect(s.recorder.getTask(task.id).status).toBe('completed');
    const run = s.recorder.events(task.id).find((e) => e.type === 'provider.run');
    expect(run?.summary).toMatch(/^Antigravity CLI run ok in \d+\.\ds$/);
    expect(JSON.parse(run!.redactedPayloadJson)).toMatchObject({ mode: 'login', status: 'ok', conversationId: 'conv-9' });
  }, 20_000);

  it('reports the patches a run applied (so main can refresh the To-dos panel for Antigravity)', async () => {
    const seen: Array<{ root: string; paths: string[] }> = [];
    const s = await setup('todo', { onPatchesApplied: (e) => seen.push(e) });
    const task = await s.runner.start({ providerId: s.p.id, prompt: "add 'x' to my to-do" });
    for (let i = 0; i < 100 && !s.broker.pending().length; i++) await new Promise((r) => setTimeout(r, 50));
    const [w] = s.broker.pending();
    s.broker.decide(w!.taskId, w!.patchId, 'approve');
    await s.runner.settled(task.id);
    expect(s.recorder.getTask(task.id).status).toBe('completed');
    expect(seen).toEqual([{ root: s.ws.root, paths: ['TODO.md'] }]);
  }, 20_000);

  it('asks once per folder before the first run; a decline starts nothing', async () => {
    let asks = 0;
    let answer = false;
    const s = await setup('ok', { confirm: async () => (asks++, answer) });
    await expect(s.runner.start(req(s.p))).rejects.toMatchObject({ code: 'VALIDATION' });
    expect(s.runner.count).toBe(0);
    answer = true;
    const t = await s.runner.start(req(s.p));
    await s.runner.settled(t.id);
    const t2 = await s.runner.start(req(s.p));
    await s.runner.settled(t2.id);
    expect(asks).toBe(2);
  }, 20_000);

  it('continues an existing chat: same task, follow-up recorded, earlier turns given to the model', async () => {
    const s = await setup('ok');
    const first = await s.runner.start(req(s.p));
    await s.runner.settled(first.id);
    const second = await s.runner.start({ providerId: s.p.id, prompt: 'and now the second thing', taskId: first.id });
    expect(second.id).toBe(first.id);
    await s.runner.settled(first.id);
    const ev = s.recorder.events(first.id);
    expect(ev.filter((e) => e.type === 'task.created')).toHaveLength(1);
    expect(ev.filter((e) => e.type === 'user.message').map((e) => JSON.parse(e.redactedPayloadJson).prompt)).toEqual(['and now the second thing']);
    expect(ev.filter((e) => e.type === 'model.response')).toHaveLength(2);
    expect(s.recorder.getTask(first.id).status).toBe('completed');
    const log = readFileSync(process.env['FAKE_LOG']!, 'utf8').split('\n').filter(Boolean);
    expect(log).toHaveLength(2);
    expect(log[1]).toContain('Earlier, the user asked: say done');
    expect(log[1]).toContain('Earlier, you replied: done');
    expect(log[1]).toContain('and now the second thing');
  }, 20_000);

  it('refuses a follow-up while the chat is running or for an unknown chat', async () => {
    const s = await setup('hang');
    const t = await s.runner.start(req(s.p));
    await expect(s.runner.start({ providerId: s.p.id, prompt: 'x', taskId: t.id })).rejects.toMatchObject({ code: 'BUSY' });
    s.runner.cancel(t.id);
    await s.runner.settled(t.id);
    await expect(s.runner.start({ providerId: s.p.id, prompt: 'x', taskId: 'nope' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  }, 20_000);

  it('allows one run at a time, and cancel kills the CLI and marks the task cancelled', async () => {
    const s = await setup('hang');
    const task = await s.runner.start(req(s.p));
    await expect(s.runner.start(req(s.p))).rejects.toMatchObject({ code: 'BUSY' });
    await new Promise((r) => setTimeout(r, 500));
    expect(s.runner.cancel(task.id)).toEqual({ cancelled: true });
    await s.runner.settled(task.id);
    expect(s.recorder.getTask(task.id).status).toBe('cancelled');
    expect(s.runner.cancel(task.id)).toEqual({ cancelled: false });
    expect(s.recorder.listTasks()).toHaveLength(1);
  }, 30_000);

  it('cancelAll waits for every run to finish', async () => {
    const s = await setup('hang');
    const task = await s.runner.start(req(s.p));
    await s.runner.cancelAll();
    expect(s.runner.count).toBe(0);
    expect(s.recorder.getTask(task.id).status).toBe('cancelled');
  }, 30_000);

  it.each([
    ['no workspace', { noWorkspace: true }, 'NO_WORKSPACE'],
    ['a disabled provider', { p: provider({ enabled: false }) }, 'PROVIDER_FAILED'],
    ['an unsupported kind', { p: provider({ kind: 'gradio-space', target: 'owner/space' }) }, 'PROVIDER_FAILED'],
    ['an invalid stored target', { p: provider({ target: JSON.stringify({ command: 'C:\\evil.exe', mode: 'adc' }) }) }, 'PROVIDER_FAILED'],
  ] as const)('refuses %s without creating a task', async (_n, opts, code) => {
    const s = await setup('ok', opts);
    await expect(s.runner.start(req(s.p))).rejects.toMatchObject({ code });
    expect(s.recorder.listTasks()).toHaveLength(0);
    expect(s.runner.count).toBe(0);
  });
});

describe('global agent slots', () => {
  it('queues a run from a second project until a slot is free, and a queued run can be cancelled', async () => {
    const limiter = createLimiter(1);
    const a = await setup('hang', { limiter });
    const b = await setup('hang', { limiter });
    const ta = await a.runner.start({ providerId: a.p.id, prompt: 'one' });
    expect(limiter.running).toBe(1);
    const tb = await b.runner.start({ providerId: b.p.id, prompt: 'two' });
    expect(b.recorder.getTask(tb.id).status).toBe('queued');
    expect(limiter.waiting).toBe(1);
    expect(b.runner.cancel(tb.id).cancelled).toBe(true);
    await b.runner.settled(tb.id);
    expect(b.recorder.getTask(tb.id).status).toBe('cancelled');
    expect(limiter.waiting).toBe(0);
    a.runner.cancel(ta.id);
    await a.runner.settled(ta.id);
    expect(limiter.running).toBe(0);
  }, 30000);
});
