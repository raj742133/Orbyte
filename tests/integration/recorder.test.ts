// Phase 4 gate: Flight Recorder redaction, append-only events, recovery, export, safe mode. Real SQLite file.
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../src/main/persistence/db';
import { createRedactor } from '../../src/main/redact';
import { createRecorder, MAX_PAYLOAD_JSON, redactPayload } from '../../src/main/agent/recorder';
import { TaskExport } from '../../src/shared/schemas/agent';
import { makeTempDir } from '../fixtures/temp-dirs';

function setup() {
  const dir = makeTempDir(join(tmpdir(), 'orbyte-rec-'));
  const file = join(dir, 'orbyte.sqlite');
  const r = openDatabase({ file, backupsDir: join(dir, 'b') });
  if (!r.db) throw new Error('db did not open');
  const redactor = createRedactor();
  return { db: r.db, file, dir, redactor, rec: createRecorder(r.db, { redactor }) };
}

describe('redactPayload', () => {
  it('blanks secret-named keys at any depth and redacts registered values in strings', () => {
    const red = createRedactor();
    red.register('s3cr3t-value-xyz');
    const out = redactPayload({ apiKey: 'abc', nested: { Authorization: 'Bearer x', note: 'uses s3cr3t-value-xyz here' }, list: ['s3cr3t-value-xyz'] }, red);
    expect(JSON.stringify(out)).not.toContain('s3cr3t-value-xyz');
    expect(JSON.stringify(out)).not.toContain('abc');
    expect(out).toMatchObject({ apiKey: '[REDACTED]', nested: { Authorization: '[REDACTED]' } });
  });
});

describe('Flight Recorder', () => {
  it('creates a task with a task.created event and records status changes as events', () => {
    const { rec } = setup();
    const t = rec.createTask({ workspaceId: 'ws' });
    expect(t.status).toBe('queued');
    rec.setStatus(t.id, 'running');
    expect(rec.getTask(t.id).status).toBe('running');
    expect(rec.events(t.id).map((e) => e.type)).toEqual(['task.created', 'task.status']);
    expect(rec.events(t.id)[0]!.schemaVersion).toBe(1);
  });

  it('redacts secrets before they reach the database file', () => {
    const { rec, db, redactor } = setup();
    redactor.register('hf_live_TOKEN_123456');
    const t = rec.createTask({ workspaceId: 'ws' });
    rec.append(t.id, { type: 'model.response', summary: 'saw hf_live_TOKEN_123456', payload: { text: 'key=hf_live_TOKEN_123456', password: 'pw' } });
    rec.savePatch(t.id, { id: 'p1', path: 'a.txt', baseHash: null, newHash: 'h', diff: '+hf_live_TOKEN_123456' });
    const raw = JSON.stringify([
      db.prepare('SELECT * FROM events').all(),
      db.prepare('SELECT * FROM patch_artifacts').all(),
    ]);
    expect(raw).not.toContain('hf_live_TOKEN_123456');
    expect(raw).not.toContain('"pw"');
  });

  it('caps oversized payloads', () => {
    const { rec } = setup();
    const t = rec.createTask({ workspaceId: 'ws' });
    const e = rec.append(t.id, { type: 'model.response', summary: 'big', payload: { text: 'x'.repeat(MAX_PAYLOAD_JSON * 2) } });
    expect(e.redactedPayloadJson.length).toBeLessThan(MAX_PAYLOAD_JSON);
    expect(JSON.parse(e.redactedPayloadJson)).toMatchObject({ truncated: true });
  });

  it('events are append-only: UPDATE and DELETE are refused by the database', () => {
    const { rec, db } = setup();
    const t = rec.createTask({ workspaceId: 'ws' });
    expect(() => db.prepare("UPDATE events SET summary = 'x'").run()).toThrow(/append-only/);
    expect(() => db.prepare('DELETE FROM events').run()).toThrow(/append-only/);
    expect(rec.events(t.id)).toHaveLength(1);
  });

  it('titles a task from its first prompt line and renames it', () => {
    const { rec } = setup();
    const t = rec.createTask({ workspaceId: 'ws', prompt: '  Fix the login bug\nand more detail ' } as never);
    expect(rec.listTasks()[0]?.title).toBe('Fix the login bug');
    expect(rec.renameTask(t.id, '  My   chat ').title).toBe('My chat');
    expect(rec.listTasks()[0]?.title).toBe('My chat');
    expect(() => rec.renameTask(t.id, '   ')).toThrow();
    expect(() => rec.renameTask('missing', 'x')).toThrow();
  });

  it('deleteTask removes a finished task with its events and patches; open tasks and other tasks are untouched', () => {
    const { rec, db } = setup();
    const done = rec.createTask({ workspaceId: 'ws' });
    rec.savePatch(done.id, { id: 'p1', path: 'a.ts', baseHash: null, newHash: 'h', diff: 'd' });
    rec.setStatus(done.id, 'completed');
    const open = rec.createTask({ workspaceId: 'ws' });
    rec.setStatus(open.id, 'running');
    expect(() => rec.deleteTask(open.id)).toThrow(/Cancel the task/);
    expect(rec.deleteTask(done.id)).toEqual({ deleted: true });
    expect(rec.deleteTask(done.id)).toEqual({ deleted: false });
    expect(rec.listTasks().map((t) => t.id)).toEqual([open.id]);
    expect(rec.patches(done.id)).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM events WHERE task_id = ?').get(done.id)).toEqual({ n: 0 });
    expect(rec.events(open.id)).toHaveLength(2);
    // The gate closes after the delete: ad hoc deletes are still refused.
    expect(db.prepare('SELECT COUNT(*) AS n FROM purge_gate').get()).toEqual({ n: 0 });
    expect(() => db.prepare('DELETE FROM events').run()).toThrow(/append-only/);
  });

  it('append to an unknown task is refused and leaves nothing behind', () => {
    const { rec, db } = setup();
    expect(() => rec.append('nope', { type: 'error', summary: 'x' })).toThrow(/not found/);
    expect(db.prepare('SELECT COUNT(*) AS n FROM events').get()).toMatchObject({ n: 0 });
  });

  it('recover() fails open tasks and expires unapplied patches, after a restart', () => {
    const { rec, db, file, dir } = setup();
    const running = rec.createTask({ workspaceId: 'ws' });
    rec.setStatus(running.id, 'awaiting-approval');
    rec.savePatch(running.id, { id: 'p1', path: 'a.txt', baseHash: 'b', newHash: 'n', diff: '' });
    const done = rec.createTask({ workspaceId: 'ws' });
    rec.setStatus(done.id, 'completed');
    db.close();

    const again = openDatabase({ file, backupsDir: join(dir, 'b') });
    const rec2 = createRecorder(again.db);
    expect(rec2.recover()).toEqual({ tasks: 1, patches: 1 });
    expect(rec2.getTask(running.id).status).toBe('failed');
    expect(rec2.getTask(done.id).status).toBe('completed');
    expect(rec2.patches(running.id)[0]!.state).toBe('expired');
    const types = rec2.events(running.id).map((e) => e.type);
    expect(types).toContain('task.interrupted');
    expect(types).toContain('patch.expired');
    expect(rec2.recover()).toEqual({ tasks: 0, patches: 0 }); // idempotent
  });

  it('export validates against the TaskExport schema', () => {
    const { rec } = setup();
    const t = rec.createTask({ workspaceId: 'ws' });
    rec.savePatch(t.id, { id: 'p1', path: 'a.txt', baseHash: null, newHash: 'n', diff: '+x' });
    const exp = rec.export(t.id);
    expect(() => TaskExport.parse(exp)).not.toThrow();
    expect(exp.artifacts).toHaveLength(1);
  });

  it('safe mode: reads are refused with SAFE_MODE, recover() is a no-op', () => {
    const rec = createRecorder(null);
    expect(rec.recover()).toEqual({ tasks: 0, patches: 0 });
    expect(() => rec.createTask({ workspaceId: 'ws' })).toThrow(expect.objectContaining({ code: 'SAFE_MODE' }));
    expect(() => rec.listTasks()).toThrow(expect.objectContaining({ code: 'SAFE_MODE' }));
  });

  it('a chat with follow-ups is still listed and complete after a restart', () => {
    const { rec, db, file, dir } = setup();
    const t = rec.createTask({ workspaceId: 'ws', prompt: 'first' });
    rec.append(t.id, { type: 'model.response', summary: 'a', payload: { type: 'final', message: 'one' } });
    rec.setStatus(t.id, 'completed');
    rec.append(t.id, { type: 'user.message', summary: 'Follow-up', payload: { prompt: 'second' } });
    rec.append(t.id, { type: 'model.response', summary: 'b', payload: { type: 'final', message: 'two' } });
    rec.setStatus(t.id, 'completed');
    db.close();
    const rec2 = createRecorder(openDatabase({ file, backupsDir: join(dir, 'b') }).db);
    rec2.recover();
    expect(rec2.listTasks().map((x) => x.id)).toEqual([t.id]);
    const types = rec2.events(t.id).map((e) => e.type);
    expect(types.filter((x) => x === 'user.message')).toHaveLength(1);
    expect(types.filter((x) => x === 'model.response')).toHaveLength(2);
    expect(rec2.getTask(t.id).status).toBe('completed');
  });
});
