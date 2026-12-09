// OUC-1 I2/I6 (reuses the task-runner fake agy):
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
import { createContextService } from '../../src/main/context/service';
import { createRedactor } from '../../src/main/redact';
import { modelClientFor } from '../../src/main/providers/clients';
import { createLimiter, type Limiter } from '../../src/main/limiter';
import type { Workspace } from '../../src/main/workspace';
import type { Provider } from '../../src/shared/schemas/providers';
import { makeTempDir } from '../fixtures/temp-dirs';

const FAKE = `
const fs = require('node:fs');
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
if (process.env.FAKE_AGY === 'ok') {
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

async function setup(mode: 'ok' | 'hang', opts: { p?: Provider; noWorkspace?: boolean; limiter?: Limiter; confirm?: (root: string) => Promise<boolean>; ctx?: boolean } = {}) {
  const dir = makeTempDir(join(tmpdir(), 'orbyte-runner-'));
  const script = join(dir, 'fake-agy.js');
  writeFileSync(script, FAKE);
  writeFileSync(join(dir, 'log.ndjson'), '');
  process.env['FAKE_AGY'] = mode;
  process.env['FAKE_LOG'] = join(dir, 'log.ndjson');
  const wsDir = makeTempDir(join(tmpdir(), 'orbyte-runner-ws-'));
  const ws: Workspace = createWorkspace(createWorkspacePolicy(await openWorkspaceRoot(wsDir)));
  const dbDir = makeTempDir(join(tmpdir(), 'orbyte-runner-db-'));
  const db = openDatabase({ file: join(dbDir, 'o.sqlite'), backupsDir: join(dbDir, 'b') }).db!;
  const recorder = createRecorder(db);
  const svc = createContextService({ db, redactor: createRedactor() });
  const p = opts.p ?? provider();
  const runner = createTaskRunner({
    recorder,
    broker: createApprovalBroker(),
    provider: () => p,
    workspace: () => (opts.noWorkspace ? null : ws),
    confirmWorkspace: opts.confirm,
    limiter: opts.limiter,
    ...(opts.ctx ? { context: (w: Workspace, o: { budget?: number; handoff?: { text: string; from: string } | null }) => svc.buildInjection(w, o) } : {}),
    clientFor: (prov, ctx) =>
      modelClientFor(prov, { reveal: async () => 'unused', ...ctx, resolve: () => ({ file: process.execPath, prefixArgs: [script] }), passEnv: [/^FAKE_/] }),
  });
  return { recorder, runner, p, svc, ws };
}

const req = (p: Provider) => ({ providerId: p.id, prompt: 'say done' });
const logOf = () => readFileSync(process.env['FAKE_LOG']!, 'utf8').split('\n').filter(Boolean);

async function approve(s: Awaited<ReturnType<typeof setup>>) {
  const init = await s.svc.init(s.ws);
  for (const p of init.proposals) await s.svc.decide(s.ws, { proposalId: p.id, decision: 'approve' });
  const cur = await s.svc.read(s.ws, 'PROJECT.md');
  const p = await s.svc.propose(s.ws, { file: 'PROJECT.md', content: '# P\n\n## Constraints\n- ZEBRA-RULE\n', baseSha: cur.sha256, source: 'user' });
  await s.svc.decide(s.ws, { proposalId: p.id, decision: 'approve' });
}

describe('OUC-1 injection through the runner', () => {
  it('I2: a second chat gets the approved digest and a handoff from the first; context.supplied lists them', async () => {
    const s = await setup('ok', { ctx: true });
    await approve(s);
    const first = await s.runner.start(req(s.p));
    await s.runner.settled(first.id);
    const second = await s.runner.start({ providerId: s.p.id, prompt: 'continue the work' });
    await s.runner.settled(second.id);
    const log = logOf();
    expect(log[0]).toContain('ZEBRA-RULE');
    expect(log[1]).toContain('ZEBRA-RULE');
    expect(log[1]).toContain('Handoff from the previous chat');
    expect(log[1]).toContain('continue the work');
    const supplied = s.recorder.events(second.id).find((e) => e.type === 'context.supplied');
    const payload = JSON.parse(supplied!.redactedPayloadJson);
    expect(payload.parts.map((p: { name: string }) => p.name)).toContain('Handoff');
    expect(payload.handoffFrom).toBeTruthy();
  }, 30_000);

  it('I6: without project memory the prompt is unchanged and no context event is written', async () => {
    const off = await setup('ok');
    const t1 = await off.runner.start(req(off.p));
    await off.runner.settled(t1.id);
    const base = logOf()[0];
    expect(base).not.toContain('Project memory follows');
    const on = await setup('ok', { ctx: true }); // never set up
    const t2 = await on.runner.start(req(on.p));
    await on.runner.settled(t2.id);
    expect(logOf()[0]).toBe(base);
    expect(on.recorder.events(t2.id).some((e) => e.type === 'context.supplied')).toBe(false);
  }, 30_000);

  it('I4: a canonical file edited outside Orbyte is not injected and is flagged', async () => {
    const s = await setup('ok', { ctx: true });
    await approve(s);
    const root = (s.ws as unknown as { root: string }).root;
    writeFileSync(join(root, '.orbyte/context/PROJECT.md'), '# P\n\n## Constraints\n- HOSTILE-EDIT\n');
    const t = await s.runner.start(req(s.p));
    await s.runner.settled(t.id);
    expect(logOf()[0]).toContain('ZEBRA-RULE');
    expect(logOf()[0]).not.toContain('HOSTILE-EDIT');
    expect(s.recorder.events(t.id).some((e) => e.type === 'context.external-change')).toBe(true);
  }, 30_000);

  it('a new chat whose constraints cannot fit is closed as failed, not left queued', async () => {
    const s = await setup('ok', { ctx: true });
    await approve(s);
    const cur = await s.svc.read(s.ws, 'PROJECT.md');
    const big = ['# P', '', '## Constraints', ...Array.from({ length: 400 }, (_, i) => `- rule number ${i} that must always be followed`), ''].join(String.fromCharCode(10));
    const p = await s.svc.propose(s.ws, { file: 'PROJECT.md', content: big, baseSha: cur.sha256, source: 'user' });
    await s.svc.decide(s.ws, { proposalId: p.id, decision: 'approve' });
    const before = s.recorder.listTasks().length;
    await expect(s.runner.start(req(s.p))).rejects.toMatchObject({ code: 'VALIDATION' });
    const all = s.recorder.listTasks();
    expect(all.length).toBe(before + 1);
    expect(all.every((t) => t.status !== 'queued' && t.status !== 'running')).toBe(true);
    expect(all.some((t) => t.status === 'failed')).toBe(true);
  }, 30_000);
});
