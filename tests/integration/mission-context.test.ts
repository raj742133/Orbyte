// OUC-5: mission memory is pinned once and passed to workers; workers cannot change it.
// The task-runner tests use a fake `agy` (a Node script); the real CLIs are covered by tests/e2e/real-context.manual.ts.
import { execFileSync } from 'node:child_process';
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
import { createMissionService, type MissionServiceDeps } from '../../src/main/mission/service';
import { ownershipViolations } from '../../src/main/mission/worktree';
import type { Workspace } from '../../src/main/workspace';
import type { Provider } from '../../src/shared/schemas/providers';
import { makeTempDir } from '../fixtures/temp-dirs';

const FAKE = `
const fs = require('node:fs');
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
out({ type: 'init', conversation_id: 'conv-9' });
out({ type: 'result', conversation_id: 'conv-9', status: 'SUCCESS', response: '{"type":"final","message":"done"}' });
`;

const saved = { FAKE_LOG: process.env['FAKE_LOG'] };
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) (v === undefined ? delete process.env[k] : (process.env[k] = v));
});

const provider = (): Provider => ({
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
});

const logOf = () => readFileSync(process.env['FAKE_LOG']!, 'utf8').split('\n').filter(Boolean);

async function runnerSetup() {
  const dir = makeTempDir(join(tmpdir(), 'orbyte-pin-'));
  const script = join(dir, 'fake-agy.js');
  writeFileSync(script, FAKE);
  writeFileSync(join(dir, 'log.ndjson'), '');
  process.env['FAKE_LOG'] = join(dir, 'log.ndjson');
  const ws: Workspace = createWorkspace(createWorkspacePolicy(await openWorkspaceRoot(makeTempDir(join(tmpdir(), 'orbyte-pin-ws-')))));
  const dbDir = makeTempDir(join(tmpdir(), 'orbyte-pin-db-'));
  const recorder = createRecorder(openDatabase({ file: join(dbDir, 'o.sqlite'), backupsDir: join(dbDir, 'b') }).db!);
  const p = provider();
  let reads = 0;
  const runner = createTaskRunner({
    recorder,
    broker: createApprovalBroker(),
    provider: () => p,
    workspace: () => ws,
    context: async () => {
      reads++;
      return { text: 'READ-FROM-WORKTREE', parts: [], dropped: [], flags: [], blocked: null, handoffFrom: null, budget: 1 };
    },
    clientFor: (prov, ctx) =>
      modelClientFor(prov, { reveal: async () => 'unused', ...ctx, resolve: () => ({ file: process.execPath, prefixArgs: [script] }), passEnv: [/^FAKE_/] }),
  });
  return { runner, recorder, p, reads: () => reads };
}

describe('OUC-5 pinned context in the task runner', () => {
  it('C1: pinned text reaches the agent and nothing is read from the worker workspace', async () => {
    const s = await runnerSetup();
    const t = await s.runner.start({
      providerId: s.p.id,
      prompt: 'do it',
      pinnedContext: { text: 'PINNED-ZEBRA', parts: [{ name: 'PROJECT.md', chars: 12 }] as never, dropped: [], flags: [], missionId: 'm1' },
    });
    await s.runner.settled(t.id);
    expect(logOf()[0]).toContain('PINNED-ZEBRA');
    expect(logOf()[0]).not.toContain('READ-FROM-WORKTREE');
    expect(s.reads()).toBe(0);
    const ev = s.recorder.events(t.id).find((e) => e.type === 'context.supplied');
    expect(JSON.parse(ev!.redactedPayloadJson)).toMatchObject({ pinned: true, missionId: 'm1' });
  }, 30_000);

  it('C2: without pinnedContext the runner reads memory as before', async () => {
    const s = await runnerSetup();
    const t = await s.runner.start({ providerId: s.p.id, prompt: 'do it' });
    await s.runner.settled(t.id);
    expect(s.reads()).toBe(1);
    expect(logOf()[0]).toContain('READ-FROM-WORKTREE');
  }, 30_000);
});

describe('OUC-5 mission service pinning', () => {
  const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8' });
  const PID = '00000000-0000-4000-8000-000000000000';
  const plan = (extra: object = {}) => ({
    title: 'm',
    ...extra,
    nodes: [
      { id: 'a', title: 'a', prompt: 'a', ownedPaths: ['a.out'] },
      { id: 'b', title: 'b', prompt: 'b', ownedPaths: ['b.out'] },
    ],
  });
  function mk(over: Partial<MissionServiceDeps> = {}) {
    const root = makeTempDir(join(tmpdir(), 'orbyte-pinsvc-'));
    g(root, 'init', '-q');
    g(root, 'config', 'user.email', 't@t');
    g(root, 'config', 'user.name', 't');
    g(root, 'config', 'commit.gpgsign', 'false');
    writeFileSync(join(root, 'x.txt'), 'x\n');
    g(root, 'add', '.');
    g(root, 'commit', '-q', '-m', 'i');
    const inputs: Array<{ pinnedContext?: { text: string; missionId: string } }> = [];
    let n = 0;
    const deps: MissionServiceDeps = {
      workspace: () => ({ root }) as never,
      baseDir: makeTempDir(join(tmpdir(), 'orbyte-pinsvc-wt-')),
      runnerFor: () =>
        ({
          start: async (i: never) => {
            inputs.push(i);
            return { id: `t${++n}` };
          },
          cancel: () => {},
          settled: async () => {},
        }) as never,
      openWorktree: async (p) => ({ root: p }) as never,
      taskStatus: () => 'completed',
      confirm: async () => true,
      confirmAction: async () => true,
      ...over,
    };
    return { svc: createMissionService(deps), inputs };
  }
  const done = async (svc: ReturnType<typeof createMissionService>, id: string) => {
    for (let i = 0; i < 400 && svc.status(id).running; i++) await new Promise((r) => setTimeout(r, 50));
    return svc.status(id);
  };
  const ctx = (text: string) => ({ text, parts: [{ name: 'PROJECT.md', chars: text.length }] as never, dropped: [], flags: [], missionId: '' });

  it('C3: memory is read once; every worker gets the identical pinned text and the status says so', async () => {
    let calls = 0;
    const { svc, inputs } = mk({ pinContext: async () => ctx(`v${++calls}`) });
    const { missionId } = await svc.start(PID, plan());
    const s = await done(svc, missionId);
    expect(calls).toBe(1);
    expect(inputs.map((i) => i.pinnedContext?.text)).toEqual(['v1', 'v1']);
    expect(inputs.every((i) => i.pinnedContext?.missionId === missionId)).toBe(true);
    expect(s.memory?.parts).toEqual(['PROJECT.md']);
  }, 60_000);

  it('C5: context:false pins nothing and workers get no pinnedContext', async () => {
    let calls = 0;
    const { svc, inputs } = mk({
      pinContext: async () => {
        calls++;
        return ctx('x');
      },
    });
    const s = await done(svc, (await svc.start(PID, plan({ context: false }))).missionId);
    expect(calls).toBe(0);
    expect(inputs.every((i) => i.pinnedContext === undefined)).toBe(true);
    expect(s.memory).toBeUndefined();
  }, 60_000);

  it('C6: blocked memory refuses the start and no worker runs', async () => {
    const { svc, inputs } = mk({
      pinContext: async () => {
        throw new Error('memory blocked');
      },
    });
    await expect(svc.start(PID, plan())).rejects.toThrow('memory blocked');
    expect(inputs).toHaveLength(0);
  }, 60_000);
});

describe('OUC-5 reserved memory paths', () => {
  it('C4: a change under .orbyte/context is a violation even when the plan owns it', () => {
    expect(ownershipViolations(['.orbyte/context/STATE.md', 'src/a.ts'], ['.orbyte', 'src'])).toEqual(['.orbyte/context/STATE.md']);
    expect(ownershipViolations(['.orbyte\\context\\local\\X.md'], ['.orbyte/context'])).toEqual(['.orbyte\\context\\local\\X.md']);
    expect(ownershipViolations(['.orbyte/other.txt'], ['.orbyte'])).toEqual([]);
  });
});
