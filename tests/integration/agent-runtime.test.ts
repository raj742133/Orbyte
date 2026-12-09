// Phase 4 gate: approval-first runtime with a scripted fake model, real workspace files and a real SQLite recorder.
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createWorkspace } from '../../src/main/workspace';
import { createWorkspacePolicy, openWorkspaceRoot } from '../../src/main/fs-policy';
import { createPatchEngine } from '../../src/main/patch/engine';
import { openDatabase } from '../../src/main/persistence/db';
import { createRecorder } from '../../src/main/agent/recorder';
import { createAgentRuntime, createApprovalBroker, type ModelClient } from '../../src/main/agent/runtime';
import { makeTempDir } from '../fixtures/temp-dirs';

const tick = () => new Promise((r) => setTimeout(r, 5));
async function until(cond: () => boolean) {
  for (let i = 0; i < 200 && !cond(); i++) await tick();
  if (!cond()) throw new Error('timed out');
}

async function setup(turns: unknown[], files: Record<string, string> = { 'f.txt': 'one\ntwo\n' }, maxSteps?: number) {
  const dir = makeTempDir(join(tmpdir(), 'orbyte-agent-'));
  for (const [n, c] of Object.entries(files)) writeFileSync(join(dir, n), c);
  const ws = createWorkspace(createWorkspacePolicy(await openWorkspaceRoot(dir)));
  const dbDir = makeTempDir(join(tmpdir(), 'orbyte-agent-db-'));
  const db = openDatabase({ file: join(dbDir, 'o.sqlite'), backupsDir: join(dbDir, 'b') }).db!;
  const recorder = createRecorder(db);
  const broker = createApprovalBroker();
  const seen: Array<readonly string[]> = [];
  const model: ModelClient = {
    async next({ history }) {
      seen.push([...history]);
      return turns.shift() ?? { type: 'final', message: 'done' };
    },
  };
  const runtime = createAgentRuntime({ engine: createPatchEngine(ws), recorder, model, broker, maxSteps });
  const task = recorder.createTask({ workspaceId: 'ws' });
  const ctl = new AbortController();
  return { dir, recorder, broker, runtime, task, ctl, seen, read: (n: string) => readFileSync(join(dir, n), 'utf8') };
}
const patchTurn = { type: 'patch', message: 'edit', ops: [{ path: 'f.txt', search: 'two', replace: '2' }] };
const types = (s: Awaited<ReturnType<typeof setup>>) => s.recorder.events(s.task.id).map((e) => e.type);

describe('agent runtime', () => {
  it('no disk change while awaiting approval; applies after approve', async () => {
    const s = await setup([patchTurn]);
    const done = s.runtime.run(s.task.id, 'p', s.ctl.signal);
    await until(() => s.broker.pending().length === 1);
    expect(s.recorder.getTask(s.task.id).status).toBe('awaiting-approval');
    expect(s.read('f.txt')).toBe('one\ntwo\n');
    const { patchId } = s.broker.pending()[0]!;
    s.broker.decide(s.task.id, patchId, 'approve');
    expect(await done).toBe('completed');
    expect(s.read('f.txt')).toBe('one\n2\n');
    expect(s.recorder.patches(s.task.id)[0]!.state).toBe('applied');
    expect(types(s)).toEqual(expect.arrayContaining(['patch.prepared', 'approval.requested', 'approval.granted', 'patch.applied']));
  });

  it('reject leaves the file alone and tells the model', async () => {
    const s = await setup([patchTurn]);
    const done = s.runtime.run(s.task.id, 'p', s.ctl.signal);
    await until(() => s.broker.pending().length === 1);
    s.broker.decide(s.task.id, s.broker.pending()[0]!.patchId, 'reject');
    expect(await done).toBe('completed');
    expect(s.read('f.txt')).toBe('one\ntwo\n');
    expect(s.recorder.patches(s.task.id)[0]!.state).toBe('rejected');
    expect(s.seen[1]!.join()).toMatch(/rejected/);
  });

  it('a decision for the wrong task is refused', async () => {
    const s = await setup([patchTurn]);
    const done = s.runtime.run(s.task.id, 'p', s.ctl.signal);
    await until(() => s.broker.pending().length === 1);
    const { patchId } = s.broker.pending()[0]!;
    expect(() => s.broker.decide('00000000-0000-4000-8000-000000000000', patchId, 'approve')).toThrow(/No patch is waiting/);
    expect(s.read('f.txt')).toBe('one\ntwo\n');
    s.ctl.abort();
    expect(await done).toBe('cancelled');
  });

  it('a stale patch is blocked: the user edit made during review survives', async () => {
    const s = await setup([patchTurn]);
    const done = s.runtime.run(s.task.id, 'p', s.ctl.signal);
    await until(() => s.broker.pending().length === 1);
    writeFileSync(join(s.dir, 'f.txt'), 'one\ntwo\nuser');
    s.broker.decide(s.task.id, s.broker.pending()[0]!.patchId, 'approve');
    expect(await done).toBe('completed');
    expect(s.read('f.txt')).toBe('one\ntwo\nuser');
    expect(s.recorder.patches(s.task.id)[0]!.state).toBe('failed');
    expect(types(s)).toContain('patch.failed');
  });

  it('invalid model output fails the task without touching disk', async () => {
    const s = await setup([{ type: 'patch', message: 'x', ops: [{ path: 'f.txt', search: 'two', replace: '2', exec: 'rm -rf /' }] }]);
    expect(await s.runtime.run(s.task.id, 'p', s.ctl.signal)).toBe('failed');
    expect(s.read('f.txt')).toBe('one\ntwo\n');
    expect(s.recorder.events(s.task.id).at(-1)!.summary).toMatch(/Model output was rejected/);
  });

  it('engine refusals (traversal) are recorded and fed back, never applied', async () => {
    const s = await setup([{ type: 'patch', message: 'x', ops: [{ path: '../out.txt', search: '', replace: 'x' }] }]);
    expect(await s.runtime.run(s.task.id, 'p', s.ctl.signal)).toBe('completed');
    expect(types(s)).toContain('patch.rejected-by-engine');
    expect(s.broker.pending()).toHaveLength(0);
  });

  it('cancel while awaiting approval: cancelled, patch expired, nothing written', async () => {
    const s = await setup([patchTurn]);
    const done = s.runtime.run(s.task.id, 'p', s.ctl.signal);
    await until(() => s.broker.pending().length === 1);
    s.ctl.abort();
    expect(await done).toBe('cancelled');
    expect(s.recorder.getTask(s.task.id).status).toBe('cancelled');
    expect(s.recorder.patches(s.task.id)[0]!.state).toBe('expired');
    expect(s.broker.pending()).toHaveLength(0);
    expect(s.read('f.txt')).toBe('one\ntwo\n');
  });

  it('stops at maxSteps without a final answer', async () => {
    const bad = { type: 'patch', message: 'x', ops: [{ path: 'missing.txt', search: 'a', replace: 'b' }] };
    const s = await setup([bad, bad, bad, bad], undefined, 2);
    expect(await s.runtime.run(s.task.id, 'p', s.ctl.signal)).toBe('failed');
    expect(s.recorder.events(s.task.id).at(-1)!.summary).toMatch(/after 2 steps/);
  });
});
