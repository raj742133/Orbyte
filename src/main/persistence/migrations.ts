// Ordered schema migrations. Append only; never edit a shipped migration.
export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'settings_and_secret_refs',
    sql: `
      CREATE TABLE settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE secret_refs (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        ciphertext_b64 TEXT NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;
    `,
  },
  {
    version: 2,
    name: 'providers',
    sql: `
      CREATE TABLE providers (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        kind TEXT NOT NULL,
        target TEXT NOT NULL,
        secret_ref_id TEXT,
        billing TEXT NOT NULL,
        privacy TEXT NOT NULL,
        latency_ms INTEGER,
        enabled INTEGER NOT NULL,
        capabilities_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;
    `,
  },
  {
    version: 3,
    name: 'flight_recorder',
    // Events are append-only: triggers refuse UPDATE and DELETE. Payloads are redacted before insert.
    sql: `
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        schema_version INTEGER NOT NULL,
        task_id TEXT NOT NULL REFERENCES tasks(id),
        agent_id TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        type TEXT NOT NULL,
        summary TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        artifact_id TEXT
      ) STRICT;
      CREATE INDEX events_task ON events(task_id, seq);
      CREATE TRIGGER events_no_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
      CREATE TRIGGER events_no_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
      CREATE TABLE patch_artifacts (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id),
        path TEXT NOT NULL,
        base_hash TEXT,
        new_hash TEXT NOT NULL,
        diff TEXT NOT NULL,
        state TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
    `,
  },
  {
    version: 4,
    name: 'flight_recorder_task_delete',
    // Events stay append-only. The one exception is the user deleting a whole finished task: the recorder
    // opens a per-task gate inside the same transaction, deletes, and closes it. Ad hoc deletes still abort.
    sql: `
      CREATE TABLE purge_gate (task_id TEXT PRIMARY KEY) STRICT;
      DROP TRIGGER events_no_delete;
      CREATE TRIGGER events_no_delete BEFORE DELETE ON events
        WHEN NOT EXISTS (SELECT 1 FROM purge_gate WHERE task_id = OLD.task_id)
        BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
    `,
  },
  {
    version: 5,
    name: 'task_title',
    // A chat title: set from the first message and renamable. Nullable; older tasks fall back to their first message.
    sql: 'ALTER TABLE tasks ADD COLUMN title TEXT;',
  },
  {
    version: 6,
    name: 'universal_context',
    // OUC-1 project memory. Approval state lives here, never in the repository: a repo cannot approve itself.
    sql: `
      CREATE TABLE context_projects (
        project_id TEXT PRIMARY KEY,
        root_key TEXT NOT NULL,
        enabled INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX context_projects_root ON context_projects(root_key);
      CREATE TABLE context_approved (
        project_id TEXT NOT NULL,
        file TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        approved_at INTEGER NOT NULL,
        source TEXT NOT NULL,
        task_id TEXT,
        PRIMARY KEY (project_id, file, sha256)
      ) STRICT;
      CREATE TABLE context_snapshots (
        project_id TEXT NOT NULL,
        file TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        content TEXT NOT NULL,
        approved_at INTEGER NOT NULL,
        source TEXT NOT NULL,
        PRIMARY KEY (project_id, file, sha256)
      ) STRICT;
      CREATE TABLE context_proposals (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        file TEXT NOT NULL,
        base_sha TEXT,
        new_sha TEXT NOT NULL,
        content TEXT NOT NULL,
        diff TEXT NOT NULL,
        source TEXT NOT NULL,
        task_id TEXT,
        redacted INTEGER NOT NULL,
        state TEXT NOT NULL,
        note TEXT,
        created_at INTEGER NOT NULL,
        decided_at INTEGER
      ) STRICT;
      CREATE INDEX context_proposals_project ON context_proposals(project_id, state);
      CREATE TABLE context_write_intents (
        proposal_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        file TEXT NOT NULL,
        new_sha TEXT NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;
    `,
  },
  {
    version: 7,
    name: 'context_projection',
    // OUC-2: the hash of the body Orbyte last wrote into a user-owned file, so a hand-edited block is detected and never overwritten.
    sql: `
      CREATE TABLE context_projection (
        project_id TEXT NOT NULL,
        target TEXT NOT NULL,
        body_sha TEXT NOT NULL,
        written_at INTEGER NOT NULL,
        PRIMARY KEY (project_id, target)
      ) STRICT;
    `,
  },
  {
    version: 8,
    name: 'task_checkpoints',
    // Phase 5: prior file contents of agent-applied patches, so Undo works after a restart. Bounded in code (see CHANGELOG-DECISIONS).
    sql: `
      CREATE TABLE task_checkpoints (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        path TEXT NOT NULL,
        before_content TEXT,
        new_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX task_checkpoints_task ON task_checkpoints (task_id, seq);
    `,
  },
  {
    version: 9,
    name: 'proof_runs',
    // Phase 6: Proof Mode results kept across restarts. result_json is already redacted and bounded by proof.ts.
    // (Numbered 9: v8 is task_checkpoints from the Phase 5 branch.)
    sql: `
      CREATE TABLE proof_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        verdict TEXT NOT NULL,
        result_json TEXT NOT NULL
      ) STRICT;
      CREATE INDEX proof_runs_project ON proof_runs (project_id, id);
    `,
  },
];
