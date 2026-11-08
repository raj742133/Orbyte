// Task runner wiring: provider -> client -> runtime -> recorder, against a fake `agy` (a Node script).
// The real CLI was never run. These tests pin Orbyte's behaviour: provider.run event, cancel, one run at a time,
// and the failures that must not create a task.
import { mkdtempSync, writeFileSync } from 'node:fs';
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
import type { Workspace } from '../../src/main/workspace';
import type { Provider } from '../../src/shared/schemas/providers';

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

async function setup(mode: 'ok' | 'hang', opts: { p?: Provider; noWorkspace?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'orbyte-runner-'));
  const script = join(dir, 'fake-agy.js');
  writeFileSync(script, FAKE);
  writeFileSync(join(dir, 'log.ndjson'), '');
  process.env['FAKE_AGY'] = mode;
  process.env['FAKE_LOG'] = join(dir, 'log.ndjson');
  const wsDir = mkdtempSync(join(tmpdir(), 'orbyte-runner-ws-'));
  const ws: Workspace = createWorkspace(createWorkspacePolicy(await openWorkspaceRoot(wsDir)));
  const dbDir = mkdtempSync(join(tmpdir(), 'orbyte-runner-db-'));
  const recorder = createRecorder(openDatabase({ file: join(dbDir, 'o.sqlite'), backupsDir: join(dbDir, 'b') }).db!);
  const p = opts.p ?? provider();
  const runner = createTaskRunner({
    recorder,
    broker: createApprovalBroker(),
    provider: () => p,
    workspace: () => (opts.noWorkspace ? null : ws),
    clientFor: (prov, ctx) =>
      modelClientFor(prov, { reveal: async () => 'unused', ...ctx, resolve: () => ({ file: process.execPath, prefixArgs: [script] }) }),
  });
  return { recorder, runner, p };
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
    expect(run?.summary).toMatch(/^Antigravity CLI \(login\) ok in \d+\.\ds$/);
    expect(JSON.parse(run!.redactedPayloadJson)).toMatchObject({ mode: 'login', status: 'ok', conversationId: 'conv-9' });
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
