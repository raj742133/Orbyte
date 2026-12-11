// Flight Recorder (Phase 4, blueprint §9/§10). Append-only, schema-versioned, redacted before persistence.
// Status changes and their events are written in one transaction. recover() turns interrupted work into a
// recorded failure; it never resumes or re-applies a patch.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AppError } from '../errors';
import { REDACTED, redactor as defaultRedactor, type Redactor } from '../redact';
import {
  AgentEvent,
  EVENT_SCHEMA_VERSION,
  PatchArtifact,
  TaskRun,
  type EventType,
} from '../../shared/schemas/agent';

type TaskStatus = TaskRun['status'];

export const MAX_PAYLOAD_JSON = 64 * 1024;
export const MAX_SUMMARY = 500;
const SECRET_KEY = /token|secret|password|passwd|api[-_]?key|authorization|cookie|credential|private[-_]?key/i;
const OPEN: readonly TaskStatus[] = ['queued', 'running', 'awaiting-approval'];

/** Redacts known secret patterns and registered values in every string, and the whole value of secret-named keys. */
export function redactPayload(value: unknown, r: Redactor = defaultRedactor, depth = 0): unknown {
  if (depth > 20) return '[TOO DEEP]';
  if (typeof value === 'string') return r.redact(value);
  if (Array.isArray(value)) return value.map((v) => redactPayload(v, r, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = SECRET_KEY.test(k) ? REDACTED : redactPayload(v, r, depth + 1);
    return out;
  }
  return value;
}

function serialize(payload: unknown, r: Redactor): string {
  const json = JSON.stringify(redactPayload(payload ?? {}, r)) ?? '{}';
  return json.length <= MAX_PAYLOAD_JSON ? json : JSON.stringify({ truncated: true, bytes: json.length, head: json.slice(0, 4096) });
}

export interface AppendInput {
  type: EventType;
  summary: string;
  payload?: unknown;
  artifactId?: string;
}

export interface Recorder {
  /** `prompt` is kept in the task.created event so the Assistant can show what was asked. */
  createTask(input: { workspaceId: string; mode?: 'approval-first' | 'autonomous'; prompt?: string }): TaskRun;
  getTask(id: string): TaskRun;
  listTasks(limit?: number): TaskRun[];
  /** Renames a chat. Display only: events stay append-only. */
  renameTask(taskId: string, title: string): TaskRun;
  setStatus(taskId: string, status: TaskStatus, event?: Omit<AppendInput, 'type'> & { type?: EventType }): TaskRun;
  append(taskId: string, e: AppendInput): AgentEvent;
  events(taskId: string): AgentEvent[];
  savePatch(taskId: string, p: { id: string; path: string; baseHash: string | null; newHash: string; diff: string }): PatchArtifact;
  setPatchState(patchId: string, state: PatchArtifact['state']): PatchArtifact;
  patches(taskId: string): PatchArtifact[];
  /** Startup: open tasks become failed with a task.interrupted event; pending/approved patches expire. */
  recover(): { tasks: number; patches: number };
  /** Deletes a finished task with its events and patches. Open tasks cannot be deleted. */
  deleteTask(taskId: string): { deleted: boolean };
  export(taskId: string): { schemaVersion: typeof EVENT_SCHEMA_VERSION; task: TaskRun; events: AgentEvent[]; artifacts: PatchArtifact[] };
}

type TaskRow = { id: string; workspace_id: string; mode: string; status: string; created_at: number; updated_at: number; title?: string | null };

/** One-line chat title from a prompt. */
const titleOf = (prompt: string) => {
  const line = prompt.trim().split(/\r?\n/)[0]!.trim().replace(/\s+/g, ' ');
  return line.length > 60 ? `${line.slice(0, 59)}…` : line;
};
type EventRow = {
  id: string;
  schema_version: number;
  task_id: string;
  agent_id: string;
  timestamp: number;
  type: string;
  summary: string;
  payload_json: string;
  artifact_id: string | null;
};
type PatchRow = { id: string; task_id: string; path: string; base_hash: string | null; new_hash: string; diff: string; state: string; created_at: number; updated_at: number };

const toTask = (r: TaskRow) =>
  TaskRun.parse({ id: r.id, workspaceId: r.workspace_id, mode: r.mode, status: r.status, ...(r.title ? { title: r.title } : {}), createdAt: Number(r.created_at), updatedAt: Number(r.updated_at) });
const toEvent = (r: EventRow) =>
  AgentEvent.parse({
    id: r.id,
    schemaVersion: Number(r.schema_version),
    taskId: r.task_id,
    agentId: r.agent_id,
    timestamp: Number(r.timestamp),
    type: r.type,
    summary: r.summary,
    redactedPayloadJson: r.payload_json,
    ...(r.artifact_id ? { artifactId: r.artifact_id } : {}),
  });
const toPatch = (r: PatchRow) =>
  PatchArtifact.parse({
    id: r.id,
    taskId: r.task_id,
    path: r.path,
    baseHash: r.base_hash,
    newHash: r.new_hash,
    diff: r.diff,
    state: r.state,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  });

export function createRecorder(
  db: DatabaseSync | null,
  opts: { redactor?: Redactor; now?: () => number; newId?: () => string; agentId?: string } = {},
): Recorder {
  const r = opts.redactor ?? defaultRedactor;
  const now = opts.now ?? Date.now;
  const newId = opts.newId ?? randomUUID;
  const agentId = opts.agentId ?? 'agent-1';
  const need = (): DatabaseSync => {
    if (!db) throw new AppError('SAFE_MODE', 'The Flight Recorder is unavailable in safe mode, so agent tasks cannot run');
    return db;
  };
  const tx = <T>(fn: (d: DatabaseSync) => T): T => {
    const d = need();
    d.exec('BEGIN IMMEDIATE');
    try {
      const out = fn(d);
      d.exec('COMMIT');
      return out;
    } catch (err) {
      d.exec('ROLLBACK');
      throw err;
    }
  };

  function getTask(id: string): TaskRun {
    const row = need().prepare('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRow | undefined;
    if (!row) throw new AppError('NOT_FOUND', 'Task not found');
    return toTask(row);
  }

  function insertEvent(d: DatabaseSync, taskId: string, e: AppendInput): AgentEvent {
    const ev: EventRow = {
      id: newId(),
      schema_version: EVENT_SCHEMA_VERSION,
      task_id: taskId,
      agent_id: agentId,
      timestamp: now(),
      type: e.type,
      summary: r.redact(e.summary).slice(0, MAX_SUMMARY),
      payload_json: serialize(e.payload, r),
      artifact_id: e.artifactId ?? null,
    };
    d.prepare(
      'INSERT INTO events (id, schema_version, task_id, agent_id, timestamp, type, summary, payload_json, artifact_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(ev.id, ev.schema_version, ev.task_id, ev.agent_id, ev.timestamp, ev.type, ev.summary, ev.payload_json, ev.artifact_id);
    return toEvent(ev);
  }

  function setStatusIn(d: DatabaseSync, taskId: string, status: TaskStatus, e?: Omit<AppendInput, 'type'> & { type?: EventType }) {
    const res = d.prepare('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?').run(status, now(), taskId);
    if (Number(res.changes) === 0) throw new AppError('NOT_FOUND', 'Task not found');
    insertEvent(d, taskId, { type: e?.type ?? 'task.status', summary: e?.summary ?? `Status: ${status}`, payload: { status, ...((e?.payload as object) ?? {}) }, artifactId: e?.artifactId });
  }

  function getPatch(d: DatabaseSync, id: string): PatchArtifact {
    const row = d.prepare('SELECT * FROM patch_artifacts WHERE id = ?').get(id) as PatchRow | undefined;
    if (!row) throw new AppError('NOT_FOUND', 'Patch not found');
    return toPatch(row);
  }

  return {
    createTask({ workspaceId, mode = 'approval-first', prompt }) {
      const id = newId();
      const t = now();
      tx((d) => {
        d.prepare('INSERT INTO tasks (id, workspace_id, mode, status, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, workspaceId, mode, 'queued', prompt ? r.redact(titleOf(prompt)) || null : null, t, t);
        insertEvent(d, id, { type: 'task.created', summary: 'Task created', payload: prompt === undefined ? { mode } : { mode, prompt } });
      });
      return getTask(id);
    },
    getTask,
    listTasks(limit = 100) {
      const d = need();
      return (d.prepare('SELECT * FROM tasks ORDER BY created_at DESC, id LIMIT ?').all(limit) as TaskRow[]).map((row) => {
        if (!row.title) {
          // Tasks made before titles existed: derive one from the recorded first message.
          const ev = d.prepare("SELECT payload_json FROM events WHERE task_id = ? AND type = 'task.created' ORDER BY seq LIMIT 1").get(row.id) as { payload_json: string } | undefined;
          try {
            const p = (ev ? JSON.parse(ev.payload_json) : {}) as { prompt?: unknown };
            if (typeof p.prompt === 'string' && p.prompt.trim()) row = { ...row, title: titleOf(p.prompt) };
          } catch {
            /* no usable prompt: the UI falls back to the task id */
          }
        }
        return toTask(row);
      });
    },
    renameTask(taskId, title) {
      const t = title.trim().replace(/\s+/g, ' ').slice(0, 120);
      if (!t) throw new AppError('VALIDATION', 'A chat title cannot be empty');
      const res = need().prepare('UPDATE tasks SET title = ? WHERE id = ?').run(r.redact(t), taskId);
      if (Number(res.changes) === 0) throw new AppError('NOT_FOUND', 'Task not found');
      return getTask(taskId);
    },
    setStatus(taskId, status, e) {
      tx((d) => setStatusIn(d, taskId, status, e));
      return getTask(taskId);
    },
    append(taskId, e) {
      return tx((d) => {
        if (!d.prepare('SELECT 1 FROM tasks WHERE id = ?').get(taskId)) throw new AppError('NOT_FOUND', 'Task not found');
        return insertEvent(d, taskId, e);
      });
    },
    events(taskId) {
      return (need().prepare('SELECT * FROM events WHERE task_id = ? ORDER BY seq').all(taskId) as EventRow[]).map(toEvent);
    },
    savePatch(taskId, p) {
      const t = now();
      return tx((d) => {
        d.prepare(
          'INSERT INTO patch_artifacts (id, task_id, path, base_hash, new_hash, diff, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        ).run(p.id, taskId, p.path, p.baseHash, p.newHash, r.redact(p.diff), 'pending', t, t);
        return getPatch(d, p.id);
      });
    },
    setPatchState(patchId, state) {
      return tx((d) => {
        d.prepare('UPDATE patch_artifacts SET state = ?, updated_at = ? WHERE id = ?').run(state, now(), patchId);
        return getPatch(d, patchId);
      });
    },
    patches(taskId) {
      return (need().prepare('SELECT * FROM patch_artifacts WHERE task_id = ? ORDER BY created_at, id').all(taskId) as PatchRow[]).map(toPatch);
    },
    recover() {
      if (!db) return { tasks: 0, patches: 0 };
      return tx((d) => {
        const open = d.prepare(`SELECT id, status FROM tasks WHERE status IN (${OPEN.map(() => '?').join(',')})`).all(...OPEN) as Array<{ id: string; status: string }>;
        const stale = d.prepare("SELECT id, task_id FROM patch_artifacts WHERE state IN ('pending', 'approved')").all() as Array<{ id: string; task_id: string }>;
        for (const p of stale) {
          d.prepare("UPDATE patch_artifacts SET state = 'expired', updated_at = ? WHERE id = ?").run(now(), p.id);
          insertEvent(d, p.task_id, { type: 'patch.expired', summary: 'Patch expired: the app stopped before it was applied', artifactId: p.id });
        }
        for (const t of open) {
          setStatusIn(d, t.id, 'failed', { type: 'task.interrupted', summary: `Interrupted while ${t.status}; nothing was resumed`, payload: { previous: t.status } });
        }
        return { tasks: open.length, patches: stale.length };
      });
    },
    deleteTask(taskId) {
      return tx((d) => {
        const row = d.prepare('SELECT status FROM tasks WHERE id = ?').get(taskId) as { status: string } | undefined;
        if (!row) return { deleted: false };
        if ((OPEN as readonly string[]).includes(row.status)) throw new AppError('CONFLICT', 'Cancel the task before deleting it');
        d.prepare('INSERT INTO purge_gate (task_id) VALUES (?)').run(taskId);
        d.prepare('DELETE FROM events WHERE task_id = ?').run(taskId);
        d.prepare('DELETE FROM patch_artifacts WHERE task_id = ?').run(taskId);
        d.prepare('DELETE FROM tasks WHERE id = ?').run(taskId);
        d.prepare('DELETE FROM purge_gate WHERE task_id = ?').run(taskId);
        return { deleted: true };
      });
    },
    export(taskId) {
      const task = getTask(taskId);
      return { schemaVersion: EVENT_SCHEMA_VERSION, task, events: this.events(taskId), artifacts: this.patches(taskId) };
    },
  };
}
