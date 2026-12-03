// Undo checkpoints (Phase 5). Prior file contents of applied patches, persisted in SQLite so Undo survives a restart.
// Revert is the same compare-and-swap as PatchEngine.revert and goes through Workspace, so the path policy applies.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { AppError } from '../errors';
import { isSensitivePath } from '../agent/runtime';
import type { Workspace } from '../workspace';

export const MAX_CHECKPOINT_BYTES = 1024 * 1024; // one prior content (the IPC write cap)
export const MAX_TASK_BYTES = 16 * 1024 * 1024; // persisted per chat; oldest rows are dropped beyond this
export const MAX_TASK_ROWS = 200;

export interface Checkpoint {
  id: string;
  taskId: string;
  seq: number;
  path: string;
  /** Content before the patch; null when the patch created the file. */
  before: string | null;
  /** Hash the agent's write produced. Revert refuses if the file no longer has it. */
  newHash: string;
  persisted: boolean;
}

const Row = z.object({
  id: z.string().min(1).max(100),
  task_id: z.string().min(1).max(100),
  seq: z.number().int().nonnegative(),
  path: z.string().min(1).max(4096),
  before_content: z.string().max(MAX_CHECKPOINT_BYTES * 4).nullable(),
  new_hash: z.string().regex(/^[0-9a-f]{64}$/),
});

export interface CheckpointStore {
  /** Records a checkpoint. Returns whether it was persisted (false: kept for this run only). */
  add(taskId: string, c: { path: string; before: string | null; newHash: string }): boolean;
  /** Newest first. Rows from before a restart come from the DB; unpersisted ones from memory. */
  list(taskId: string): Checkpoint[];
  remove(id: string): void;
}

const bytes = (s: string | null) => (s === null ? 0 : Buffer.byteLength(s));

export function createCheckpointStore(db: DatabaseSync | null, newId: () => string = randomUUID): CheckpointStore {
  const mem = new Map<string, Checkpoint[]>(); // this run's unpersisted rows

  function fromDb(taskId: string): Checkpoint[] {
    if (!db) return [];
    const out: Checkpoint[] = [];
    for (const raw of db.prepare('SELECT id, task_id, seq, path, before_content, new_hash FROM task_checkpoints WHERE task_id = ? ORDER BY seq').all(taskId)) {
      const r = Row.safeParse(raw);
      if (!r.success) continue; // a damaged row is ignored, never trusted
      out.push({ id: r.data.id, taskId: r.data.task_id, seq: r.data.seq, path: r.data.path, before: r.data.before_content, newHash: r.data.new_hash, persisted: true });
    }
    return out;
  }

  const all = (taskId: string): Checkpoint[] => [...fromDb(taskId), ...(mem.get(taskId) ?? [])].sort((a, b) => a.seq - b.seq);

  function trim(taskId: string): void {
    if (!db) return;
    const rows = db.prepare('SELECT id, before_content FROM task_checkpoints WHERE task_id = ? ORDER BY seq DESC').all(taskId) as Array<{ id: string; before_content: string | null }>;
    let total = 0;
    rows.forEach((r, i) => {
      total += bytes(r.before_content);
      if (i >= MAX_TASK_ROWS || total > MAX_TASK_BYTES) db.prepare('DELETE FROM task_checkpoints WHERE id = ?').run(r.id);
    });
  }

  return {
    add(taskId, c) {
      const seq = Math.max(-1, ...all(taskId).map((x) => x.seq)) + 1;
      const eligible = Boolean(db) && !isSensitivePath(c.path) && bytes(c.before) <= MAX_CHECKPOINT_BYTES;
      const cp: Checkpoint = { id: newId(), taskId, seq, path: c.path, before: c.before, newHash: c.newHash, persisted: false };
      if (eligible) {
        try {
          db!.prepare('INSERT INTO task_checkpoints (id, task_id, seq, path, before_content, new_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
            cp.id, taskId, seq, c.path, c.before, c.newHash, Date.now(),
          );
          cp.persisted = true;
          trim(taskId);
        } catch {
          /* read-only/safe mode or a full disk: keep it in memory */
        }
      }
      if (!cp.persisted) mem.set(taskId, [...(mem.get(taskId) ?? []), cp]);
      return cp.persisted;
    },
    list: (taskId) => all(taskId).reverse(),
    remove(id) {
      for (const [k, v] of mem) mem.set(k, v.filter((c) => c.id !== id));
      try {
        db?.prepare('DELETE FROM task_checkpoints WHERE id = ?').run(id);
      } catch {
        /* best effort */
      }
    },
  };
}

/** Restores one checkpoint. Throws CONFLICT if the file changed since the agent wrote it, NOT_FOUND if it is gone. */
export async function revertCheckpoint(ws: Workspace, c: Pick<Checkpoint, 'path' | 'before' | 'newHash'>): Promise<void> {
  const now = await ws.read(c.path); // path policy applies here
  if (now.hash !== c.newHash) throw new AppError('CONFLICT', `${c.path} changed after the agent wrote it; not reverting`);
  if (c.before === null) await ws.remove(c.path);
  else await ws.write(c.path, c.before, c.newHash);
}
