// Inline diff review (A): approvals:preview returns the waiting patch's base + proposed text from the patch engine,
// block numbering matches approvals:decide `keep`, and a decided/unknown/foreign patch has no preview.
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
import { agentHandlers } from '../../src/main/agent/handlers';
import { blockRanges } from '../../src/shared/diff-ranges';
import { makeTempDir } from '../fixtures/temp-dirs';

const tick = () => new Promise((r) => setTimeout(r, 5));
async function until(cond: () => boolean) {
  for (let i = 0; i < 200 && !cond(); i++) await tick();
  if (!cond()) throw new Error('timed out');
}

async function setup(original: string, turn: unknown) {
  const dir = makeTempDir(join(tmpdir(), 'orbyte-preview-'));
  writeFileSync(join(dir, 'f.txt'), original);
  const ws = createWorkspace(createWorkspacePolicy(await openWorkspaceRoot(dir)));
  const dbDir = makeTempDir(join(tmpdir(), 'orbyte-preview-db-'));
  const db = openDatabase({ file: join(dbDir, 'o.sqlite'), backupsDir: join(dbDir, 'b') }).db!;
  const recorder = createRecorder(db);
  const broker = createApprovalBroker();
  const turns = [turn];
  const model: ModelClient = { next: async () => turns.shift() ?? { type: 'final', message: 'done' } };
  const runtime = createAgentRuntime({ engine: createPatchEngine(ws), recorder, model, broker });
  const task = recorder.createTask({ workspaceId: 'ws' });
  const ctl = new AbortController();
  const h = agentHandlers(recorder, broker);
  return { dir, broker, runtime, task, ctl, h, read: () => readFileSync(join(dir, 'f.txt'), 'utf8') };
}

const ORIGINAL = 'a\nb\nc\nd\ne\nf\ng\n';
const TWO_BLOCKS = { type: 'patch', message: 'edit', ops: [{ path: 'f.txt', search: 'b\nc\nd\ne\nf', replace: 'B\nc\nd\ne\nF' }] };

describe('approvals:preview', () => {
  it('returns base and proposed text of a waiting patch, without touching disk', async () => {
    const s = await setup(ORIGINAL, TWO_BLOCKS);
    const done = s.runtime.run(s.task.id, 'p', s.ctl.signal);
    await until(() => s.broker.pending().length === 1);
    const { patchId } = s.broker.pending()[0]!;
    const p = await s.h['approvals:preview']({ taskId: s.task.id, patchId });
    expect(p.path).toBe('f.txt');
    expect(p.base).toBe(ORIGINAL);
    expect(p.proposed).toBe('a\nB\nc\nd\ne\nF\ng\n');
    expect(s.read()).toBe(ORIGINAL);
    // Two change blocks, on lines 2 and 6 of the proposed file.
    const blocks = blockRanges(p.diff);
    expect(blocks.map((b) => [b.newStart, b.newEnd, b.added, b.removed])).toEqual([
      [2, 2, 1, 1],
      [6, 6, 1, 1],
    ]);
    s.ctl.abort();
    expect(await done).toBe('cancelled');
  });

  it('keeping one block (the index the editor checkbox sends) writes only that block', async () => {
    const s = await setup(ORIGINAL, TWO_BLOCKS);
    const done = s.runtime.run(s.task.id, 'p', s.ctl.signal);
    await until(() => s.broker.pending().length === 1);
    const { patchId } = s.broker.pending()[0]!;
    s.h['approvals:decide']({ taskId: s.task.id, patchId, decision: 'approve', keep: [1] });
    expect(await done).toBe('completed');
    expect(s.read()).toBe('a\nb\nc\nd\ne\nF\ng\n');
  });

  it('refuses a foreign task id, an unknown patch, and a patch that was already decided', async () => {
    const s = await setup(ORIGINAL, TWO_BLOCKS);
    const done = s.runtime.run(s.task.id, 'p', s.ctl.signal);
    await until(() => s.broker.pending().length === 1);
    const { patchId } = s.broker.pending()[0]!;
    expect(() => s.h['approvals:preview']({ taskId: '00000000-0000-4000-8000-000000000000', patchId })).toThrow(/No patch is waiting/);
    expect(() => s.h['approvals:preview']({ taskId: s.task.id, patchId: '00000000-0000-4000-8000-000000000001' })).toThrow(/No patch is waiting/);
    s.h['approvals:decide']({ taskId: s.task.id, patchId, decision: 'reject' });
    expect(await done).toBe('completed');
    expect(() => s.h['approvals:preview']({ taskId: s.task.id, patchId })).toThrow(/No patch is waiting/);
  });

  it('a new file has a null base', async () => {
    const s = await setup(ORIGINAL, { type: 'patch', message: 'new', ops: [{ path: 'n.txt', search: '', replace: 'hi\n' }] });
    const done = s.runtime.run(s.task.id, 'p', s.ctl.signal);
    await until(() => s.broker.pending().length === 1);
    const p = await s.h['approvals:preview']({ taskId: s.task.id, patchId: s.broker.pending()[0]!.patchId });
    expect(p.base).toBeNull();
    expect(p.proposed).toBe('hi\n');
    s.ctl.abort();
    await done;
  });
});

describe('blockRanges', () => {
  it('reports a pure deletion with no new lines', () => {
    const diff = ['--- a/x', '+++ b/x', ' a', '-b', '-c', ' d'].join('\n');
    expect(blockRanges(diff)).toEqual([{ index: 0, newStart: 2, newEnd: 1, oldStart: 2, oldEnd: 3, added: 0, removed: 2 }]);
  });
  it('reports a pure insertion', () => {
    const diff = ['--- a/x', '+++ b/x', ' a', '+n1', '+n2', ' b'].join('\n');
    expect(blockRanges(diff)).toEqual([{ index: 0, newStart: 2, newEnd: 3, oldStart: 2, oldEnd: 1, added: 2, removed: 0 }]);
  });
});
