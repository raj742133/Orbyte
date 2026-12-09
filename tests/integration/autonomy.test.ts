// Phase 5 gate: bounded autonomy, budgets, cancellation, checkpoints/undo and adversarial permission cases.
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createWorkspace } from '../../src/main/workspace';
import { createWorkspacePolicy, openWorkspaceRoot } from '../../src/main/fs-policy';
import { createPatchEngine } from '../../src/main/patch/engine';
import { openDatabase } from '../../src/main/persistence/db';
import { createRecorder } from '../../src/main/agent/recorder';
import { createAgentRuntime, createApprovalBroker, isSensitivePath, type Autonomy, type ModelClient } from '../../src/main/agent/runtime';
import { ModelTurn, TaskRunRequest } from '../../src/shared/schemas/agent';
import { makeTempDir } from '../fixtures/temp-dirs';

const tick = () => new Promise((r) => setTimeout(r, 5));
async function until(cond: () => boolean) {
  for (let i = 0; i < 200 && !cond(); i++) await tick();
  if (!cond()) throw new Error('timed out');
}

const BIG: Autonomy = { maxSteps: 20, maxPatches: 10, maxFiles: 10, maxMs: 600_000 };

async function setup(turns: unknown[], files: Record<string, string>, autonomy?: Autonomy) {
  const dir = makeTempDir(join(tmpdir(), 'orbyte-auto-'));
  for (const [n, c] of Object.entries(files)) {
    mkdirSync(join(dir, n, '..'), { recursive: true });
    writeFileSync(join(dir, n), c);
  }
  const ws = createWorkspace(createWorkspacePolicy(await openWorkspaceRoot(dir)));
  const dbDir = makeTempDir(join(tmpdir(), 'orbyte-auto-db-'));
  const recorder = createRecorder(openDatabase({ file: join(dbDir, 'o.sqlite'), backupsDir: join(dbDir, 'b') }).db!);
  const broker = createApprovalBroker();
  const engine = createPatchEngine(ws);
  const applied: string[] = [];
  const model: ModelClient = { async next() { return turns.shift() ?? { type: 'final', message: 'done' }; } };
  const runtime = createAgentRuntime({ engine, recorder, model, broker, ...(autonomy ? { autonomy } : {}), onApplied: (id) => applied.push(id) });
  const task = recorder.createTask({ workspaceId: 'ws', mode: autonomy ? 'autonomous' : 'approval-first' });
  const ctl = new AbortController();
  return { dir, engine, recorder, broker, runtime, task, ctl, applied, read: (n: string) => readFileSync(join(dir, n), 'utf8') };
}
const patch = (path: string, search: string, replace: string) => ({ path, search, replace });
const turn = (...ops: ReturnType<typeof patch>[]) => ({ type: 'patch', message: 'edit', ops });

describe('autonomous mode', () => {
  it('applies a patch with no broker wait and records it as auto-approved', async () => {
    const s = await setup([turn(patch('a.txt', 'x', 'y'))], { 'a.txt': 'x' }, BIG);
    expect(await s.runtime.run(s.task.id, 'p', s.ctl.signal)).toBe('completed');
    expect(s.read('a.txt')).toBe('y');
    const granted = s.recorder.events(s.task.id).find((e) => e.type === 'approval.granted')!;
    expect(JSON.parse(granted.redactedPayloadJson)).toMatchObject({ auto: true });
    expect(s.applied).toHaveLength(1);
  });

  it('approval-first (no autonomy) still waits for a click', async () => {
    const s = await setup([turn(patch('a.txt', 'x', 'y'))], { 'a.txt': 'x' });
    const done = s.runtime.run(s.task.id, 'p', s.ctl.signal);
    await until(() => s.broker.pending().length === 1);
    expect(s.read('a.txt')).toBe('x');
    s.ctl.abort();
    expect(await done).toBe('cancelled');
  });

  it.each(['.git/config', '.env.local', 'package.json', '.github/workflows/x.yml', '.vscode/tasks.json', '.npmrc', 'pnpm-lock.yaml'])(
    'sensitive path %s still waits for approval',
    async (path) => {
      const s = await setup([turn(patch(path, 'x', 'y'))], { [path]: 'x' }, BIG);
      const done = s.runtime.run(s.task.id, 'p', s.ctl.signal);
      await until(() => s.broker.pending().length === 1);
      expect(s.read(path)).toBe('x');
      s.ctl.abort();
      expect(await done).toBe('cancelled');
    },
  );

  it('patch budget: later patches fall back to approval', async () => {
    const s = await setup([turn(patch('a.txt', 'a', 'A'), patch('b.txt', 'b', 'B'))], { 'a.txt': 'a', 'b.txt': 'b' }, { ...BIG, maxPatches: 1 });
    const done = s.runtime.run(s.task.id, 'p', s.ctl.signal);
    await until(() => s.broker.pending().length === 1);
    expect(s.read('a.txt')).toBe('A');
    expect(s.read('b.txt')).toBe('b');
    expect(s.recorder.events(s.task.id).some((e) => e.summary.includes('patch budget reached'))).toBe(true);
    s.ctl.abort();
    await done;
  });

  it('file budget: a new file beyond the limit needs approval', async () => {
    const s = await setup([turn(patch('a.txt', 'a', 'A'), patch('b.txt', 'b', 'B'))], { 'a.txt': 'a', 'b.txt': 'b' }, { ...BIG, maxFiles: 1 });
    const done = s.runtime.run(s.task.id, 'p', s.ctl.signal);
    await until(() => s.broker.pending().length === 1);
    expect(s.read('b.txt')).toBe('b');
    s.ctl.abort();
    await done;
  });

  it('time budget: once elapsed, patches need approval', async () => {
    const s = await setup([turn(patch('a.txt', 'a', 'A'))], { 'a.txt': 'a' }, { ...BIG, maxMs: 0 });
    const done = s.runtime.run(s.task.id, 'p', s.ctl.signal);
    await until(() => s.broker.pending().length === 1);
    expect(s.read('a.txt')).toBe('a');
    s.ctl.abort();
    await done;
  });

  it('cancel between patches stops the run before the next patch is applied', async () => {
    const s = await setup([turn(patch('a.txt', 'a', 'A'), patch('b.txt', 'b', 'B'))], { 'a.txt': 'a', 'b.txt': 'b' }, BIG);
    const orig = s.engine.apply.bind(s.engine);
    s.engine.apply = async (id: string) => {
      const r = await orig(id);
      s.ctl.abort();
      return r;
    };
    expect(await s.runtime.run(s.task.id, 'p', s.ctl.signal)).toBe('cancelled');
    expect(s.read('a.txt')).toBe('A');
    expect(s.read('b.txt')).toBe('b');
  });

  it('refuses paths outside the workspace even in autonomous mode', async () => {
    const s = await setup([turn(patch('../escape.txt', 'a', 'b'), patch('..\\escape2.txt', 'a', 'b'))], { 'a.txt': 'a' }, BIG);
    expect(await s.runtime.run(s.task.id, 'p', s.ctl.signal)).toBe('completed');
    expect(s.applied).toHaveLength(0);
    expect(s.recorder.events(s.task.id).filter((e) => e.type === 'patch.rejected-by-engine')).toHaveLength(2);
  });
});

describe('autonomy switch cannot come from the model', () => {
  it('ModelTurn rejects an autonomous key', () => {
    expect(ModelTurn.safeParse({ type: 'final', message: 'x', autonomous: true }).success).toBe(false);
    expect(ModelTurn.safeParse({ type: 'patch', message: 'x', ops: [], autonomous: true }).success).toBe(false);
  });
  it('tasks:run accepts a boolean autonomous flag only', () => {
    const base = { providerId: '00000000-0000-4000-8000-0000000000a1', prompt: 'p' };
    expect(TaskRunRequest.safeParse({ ...base, autonomous: true }).success).toBe(true);
    expect(TaskRunRequest.safeParse({ ...base, autonomous: 'yes' }).success).toBe(false);
  });
});

describe('isSensitivePath', () => {
  it.each([
    '.git/config', '.GIT/hooks/pre-commit', '.env', '.env.local', 'sub/.env.production', 'package.json', 'PACKAGE.JSON.', 'package.json::$DATA',
    'package.json ', '.github/workflows/x.yml', 'a\\.vscode\\settings.json', 'PACKAG~1.JSO', '.orbyte/db', '.npmrc', 'yarn.lock', '', '.', './.git/x',
  ])('flags %j', (p) => expect(isSensitivePath(p)).toBe(true));
  it.each(['src/index.ts', 'README.md', 'docs/package.json.md', 'src/envelope.ts', 'gitignore.txt'])('allows %j', (p) => expect(isSensitivePath(p)).toBe(false));
});

describe('undo (engine checkpoints)', () => {
  it('reverts edits and removes created files, newest first', async () => {
    const s = await setup([turn(patch('a.txt', 'a', 'A')), turn(patch('a.txt', 'A', 'AA'))], { 'a.txt': 'a' }, BIG);
    await s.runtime.run(s.task.id, 'p', s.ctl.signal);
    expect(s.read('a.txt')).toBe('AA');
    for (const id of [...s.applied].reverse()) await s.engine.revert(id);
    expect(s.read('a.txt')).toBe('a');
  });

  it('refuses to overwrite a file edited after the agent wrote it', async () => {
    const s = await setup([turn(patch('a.txt', 'a', 'A'))], { 'a.txt': 'a' }, BIG);
    await s.runtime.run(s.task.id, 'p', s.ctl.signal);
    writeFileSync(join(s.dir, 'a.txt'), 'user edit');
    await expect(s.engine.revert(s.applied[0]!)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(s.read('a.txt')).toBe('user edit');
  });

  it('cannot revert a patch that was never applied, or twice', async () => {
    const s = await setup([turn(patch('a.txt', 'a', 'A'))], { 'a.txt': 'a' }, BIG);
    await s.runtime.run(s.task.id, 'p', s.ctl.signal);
    await s.engine.revert(s.applied[0]!);
    await expect(s.engine.revert(s.applied[0]!)).rejects.toBeDefined();
    expect(existsSync(join(s.dir, 'a.txt'))).toBe(true);
  });
});

describe('task runner undo', () => {
  it('runs autonomously, undoes newest-first, skips edited files; BUSY while running; NOT_FOUND unknown', async () => {
    const { createTaskRunner } = await import('../../src/main/agent/tasks');
    const dir = makeTempDir(join(tmpdir(), 'orbyte-undo-'));
    writeFileSync(join(dir, 'a.txt'), 'a');
    writeFileSync(join(dir, 'b.txt'), 'b');
    const ws = createWorkspace(createWorkspacePolicy(await openWorkspaceRoot(dir)));
    const dbDir = makeTempDir(join(tmpdir(), 'orbyte-undo-db-'));
    const recorder = createRecorder(openDatabase({ file: join(dbDir, 'o.sqlite'), backupsDir: join(dbDir, 'b') }).db!);
    const turns: unknown[] = [turn(patch('a.txt', 'a', 'A'), patch('b.txt', 'b', 'B'))];
    const runner = createTaskRunner({
      recorder,
      broker: createApprovalBroker(),
      provider: () => ({ id: 'p', enabled: true }) as never,
      workspace: () => ws,
      clientFor: async () => ({ async next() { return turns.shift() ?? { type: 'final', message: 'done' }; } }),
    });
    const t = await runner.start({ providerId: 'p', prompt: 'go', autonomous: true });
    await expect(runner.undo(t.id)).rejects.toMatchObject({ code: 'BUSY' });
    await runner.settled(t.id);
    expect(recorder.getTask(t.id).mode).toBe('autonomous');
    writeFileSync(join(dir, 'b.txt'), 'user edit');
    expect(await runner.undo(t.id)).toEqual({ undone: 1, skipped: 1 });
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('a');
    expect(readFileSync(join(dir, 'b.txt'), 'utf8')).toBe('user edit');
    expect(recorder.events(t.id).filter((e) => e.type === 'task.undone')).toHaveLength(2);
    await expect(runner.undo('nope')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
