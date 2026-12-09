// Phase 5: undo checkpoints survive an app restart (a fresh DB handle, store, runner and workspace on the same files).
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createWorkspace } from '../../src/main/workspace';
import { createWorkspacePolicy, openWorkspaceRoot } from '../../src/main/fs-policy';
import { openDatabase } from '../../src/main/persistence/db';
import { createRecorder } from '../../src/main/agent/recorder';
import { createApprovalBroker } from '../../src/main/agent/runtime';
import { createTaskRunner } from '../../src/main/agent/tasks';
import { createCheckpointStore, MAX_CHECKPOINT_BYTES, MAX_TASK_ROWS } from '../../src/main/patch/checkpoints';
import { makeTempDir } from '../fixtures/temp-dirs';

const patch = (path: string, search: string, replace: string) => ({ path, search, replace });
const turn = (...ops: ReturnType<typeof patch>[]) => ({ type: 'patch', message: 'edit', ops });

async function boot(dir: string, dbFile: string, turns: unknown[] = []) {
  const opened = openDatabase({ file: dbFile, backupsDir: join(dbFile, '..', 'b') });
  const db = opened.db!;
  const ws = createWorkspace(createWorkspacePolicy(await openWorkspaceRoot(dir)), { trash: async (abs) => rmSync(abs) });
  const recorder = createRecorder(db);
  const runner = createTaskRunner({
    recorder,
    broker: createApprovalBroker(),
    checkpoints: createCheckpointStore(db),
    provider: () => ({ id: 'p', enabled: true }) as never,
    workspace: () => ws,
    clientFor: async () => ({
      async next() {
        return turns.shift() ?? { type: 'final', message: 'done' };
      },
    }),
  });
  return { db, recorder, runner, store: createCheckpointStore(db) };
}

function project(files: Record<string, string>) {
  const dir = makeTempDir(join(tmpdir(), 'orbyte-cp-'));
  for (const [n, c] of Object.entries(files)) {
    mkdirSync(join(dir, n, '..'), { recursive: true });
    writeFileSync(join(dir, n), c);
  }
  const dbDir = makeTempDir(join(tmpdir(), 'orbyte-cp-db-'));
  return { dir, dbFile: join(dbDir, 'o.sqlite'), read: (n: string) => readFileSync(join(dir, n), 'utf8') };
}

const openDb = (dbFile: string) => openDatabase({ file: dbFile, backupsDir: join(dbFile, '..', 'b') }).db!;

describe('checkpoints survive a restart', () => {
  it('undoes newest-first after reopening the DB; rows are deleted afterwards', async () => {
    const p = project({ 'a.txt': 'a', 'b.txt': 'b' });
    const first = await boot(p.dir, p.dbFile, [turn(patch('a.txt', 'a', 'A')), turn(patch('b.txt', 'b', 'B'), patch('a.txt', 'A', 'AA'))]);
    const t = await first.runner.start({ providerId: 'p', prompt: 'go', autonomous: true });
    await first.runner.settled(t.id);
    await first.runner.start({ providerId: 'p', prompt: 'more', autonomous: true, taskId: t.id });
    await first.runner.settled(t.id);
    expect(p.read('a.txt')).toBe('AA');
    expect(p.read('b.txt')).toBe('B');
    first.db.close(); // "quit"

    const second = await boot(p.dir, p.dbFile);
    expect(second.store.list(t.id).map((c) => c.path)).toEqual(['a.txt', 'b.txt', 'a.txt']);
    expect(await second.runner.undo(t.id)).toEqual({ undone: 3, skipped: 0 });
    expect(p.read('a.txt')).toBe('a');
    expect(p.read('b.txt')).toBe('b');
    expect(second.store.list(t.id)).toEqual([]);
    expect(await second.runner.undo(t.id)).toEqual({ undone: 0, skipped: 0 });
    second.db.close();
  });

  it('removes a file the patch created', async () => {
    const p = project({ 'keep.txt': 'k' });
    const first = await boot(p.dir, p.dbFile, [turn(patch('new.txt', '', 'hello'))]);
    const t = await first.runner.start({ providerId: 'p', prompt: 'go', autonomous: true });
    await first.runner.settled(t.id);
    first.db.close();
    const second = await boot(p.dir, p.dbFile);
    expect(await second.runner.undo(t.id)).toEqual({ undone: 1, skipped: 0 });
    expect(existsSync(join(p.dir, 'new.txt'))).toBe(false);
    second.db.close();
  });

  it('CONFLICT: a file edited after the restart is left alone and kept for a retry', async () => {
    const p = project({ 'a.txt': 'a' });
    const first = await boot(p.dir, p.dbFile, [turn(patch('a.txt', 'a', 'A'))]);
    const t = await first.runner.start({ providerId: 'p', prompt: 'go', autonomous: true });
    await first.runner.settled(t.id);
    first.db.close();
    writeFileSync(join(p.dir, 'a.txt'), 'user edit');
    const second = await boot(p.dir, p.dbFile);
    expect(await second.runner.undo(t.id)).toEqual({ undone: 0, skipped: 1 });
    expect(p.read('a.txt')).toBe('user edit');
    expect(second.store.list(t.id)).toHaveLength(1);
    expect(second.recorder.events(t.id).some((e) => e.type === 'task.undone' && /changed after the agent wrote it/.test(e.summary ?? ''))).toBe(true);
    // the user puts the agent's text back: now it can be undone
    writeFileSync(join(p.dir, 'a.txt'), 'A');
    expect(await second.runner.undo(t.id)).toEqual({ undone: 1, skipped: 0 });
    expect(p.read('a.txt')).toBe('a');
    second.db.close();
  });

  it('missing file: skipped, not recreated', async () => {
    const p = project({ 'a.txt': 'a' });
    const first = await boot(p.dir, p.dbFile, [turn(patch('a.txt', 'a', 'A'))]);
    const t = await first.runner.start({ providerId: 'p', prompt: 'go', autonomous: true });
    await first.runner.settled(t.id);
    first.db.close();
    rmSync(join(p.dir, 'a.txt'));
    const second = await boot(p.dir, p.dbFile);
    expect(await second.runner.undo(t.id)).toEqual({ undone: 0, skipped: 1 });
    expect(existsSync(join(p.dir, 'a.txt'))).toBe(false);
    second.db.close();
  });

  it('refuses an escaping path from a tampered row, and a chat from another folder', async () => {
    const p = project({ 'a.txt': 'a' });
    const outside = project({ 'victim.txt': 'safe' });
    const first = await boot(p.dir, p.dbFile, [turn(patch('a.txt', 'a', 'A'))]);
    const t = await first.runner.start({ providerId: 'p', prompt: 'go', autonomous: true });
    await first.runner.settled(t.id);
    const escape = '../' + join(outside.dir, 'victim.txt').split(/[\\/]/).slice(-2).join('/');
    first.db.prepare('UPDATE task_checkpoints SET path = ?').run(escape);
    first.db.close();
    const second = await boot(p.dir, p.dbFile);
    const r = await second.runner.undo(t.id);
    expect(r.undone).toBe(0);
    expect(outside.read('victim.txt')).toBe('safe');
    second.db.close();

    const other = project({});
    const third = await boot(other.dir, p.dbFile);
    await expect(third.runner.undo(t.id)).rejects.toMatchObject({ code: 'VALIDATION' });
    third.db.close();
  });
});

describe('checkpoint bounds', () => {
  const hash = 'a'.repeat(64);
  it('does not persist sensitive or oversized contents; they stay in memory for this run', () => {
    const p = project({});
    const db = openDb(p.dbFile);
    const store = createCheckpointStore(db);
    expect(store.add('t', { path: '.env.local', before: 'SECRET=1', newHash: hash })).toBe(false);
    expect(store.add('t', { path: 'big.txt', before: 'x'.repeat(MAX_CHECKPOINT_BYTES + 1), newHash: hash })).toBe(false);
    expect(store.add('t', { path: 'ok.txt', before: 'ok', newHash: hash })).toBe(true);
    expect(store.list('t').map((c) => c.path)).toEqual(['ok.txt', 'big.txt', '.env.local']);
    expect(JSON.stringify(db.prepare('SELECT * FROM task_checkpoints').all())).not.toContain('SECRET=1');
    expect(createCheckpointStore(db).list('t').map((c) => c.path)).toEqual(['ok.txt']); // after a restart only the persisted one
    db.close();
  });

  it('keeps the newest rows when a chat exceeds the row cap', () => {
    const p = project({});
    const db = openDb(p.dbFile);
    const store = createCheckpointStore(db);
    for (let i = 0; i < MAX_TASK_ROWS + 5; i++) store.add('t', { path: `f${i}.txt`, before: 'x', newHash: hash });
    const rows = store.list('t');
    expect(rows).toHaveLength(MAX_TASK_ROWS);
    expect(rows[0]!.path).toBe(`f${MAX_TASK_ROWS + 4}.txt`);
    db.close();
  });

  it('ignores a damaged row', () => {
    const p = project({});
    const db = openDb(p.dbFile);
    db.prepare('INSERT INTO task_checkpoints (id, task_id, seq, path, before_content, new_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run('x', 't', 0, 'a.txt', 'a', 'not-a-hash', 1);
    expect(createCheckpointStore(db).list('t')).toEqual([]);
    db.close();
  });
});
