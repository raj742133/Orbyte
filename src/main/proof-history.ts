// Phase 6: Proof Mode results kept across restarts, in the existing SQLite DB (migration v8, proof_runs).
// A result is already bounded and redacted by proof.ts (evidence is cut and passed through the redactor before it is
// returned), and it is validated against the ProofResult schema again when read back, so a damaged row is dropped
// instead of reaching the renderer. History is per project id and keeps only the newest MAX_PER_PROJECT runs.
import type { DatabaseSync } from 'node:sqlite';
import { ProofResult } from '../shared/schemas/proof';

export const MAX_PER_PROJECT = 50;

export interface ProofHistory {
  /** Never throws: a result that cannot be stored must not turn a finished check run into an error. Returns whether it was stored. */
  record(projectId: string, result: ProofResult): boolean;
  /** Newest first. */
  list(projectId: string, limit?: number): ProofResult[];
}

export function createProofHistory(db: DatabaseSync | null): ProofHistory {
  return {
    record(projectId, result) {
      if (!db) return false;
      try {
        const parsed = ProofResult.parse(result);
        db.prepare('INSERT INTO proof_runs (project_id, started_at, verdict, result_json) VALUES (?, ?, ?, ?)').run(
          projectId,
          parsed.startedAt,
          parsed.verdict,
          JSON.stringify(parsed),
        );
        db.prepare(
          'DELETE FROM proof_runs WHERE project_id = ? AND id NOT IN (SELECT id FROM proof_runs WHERE project_id = ? ORDER BY id DESC LIMIT ?)',
        ).run(projectId, projectId, MAX_PER_PROJECT);
        return true;
      } catch {
        return false;
      }
    },
    list(projectId, limit = 20) {
      if (!db) return [];
      const n = Math.min(Math.max(Math.trunc(limit) || 1, 1), MAX_PER_PROJECT);
      let rows: Array<{ result_json: string }>;
      try {
        rows = db.prepare('SELECT result_json FROM proof_runs WHERE project_id = ? ORDER BY id DESC LIMIT ?').all(projectId, n) as Array<{ result_json: string }>;
      } catch {
        return [];
      }
      const out: ProofResult[] = [];
      for (const r of rows) {
        try {
          const v = ProofResult.safeParse(JSON.parse(r.result_json));
          if (v.success) out.push(v.data);
        } catch {
          /* damaged row: skip */
        }
      }
      return out;
    },
  };
}
