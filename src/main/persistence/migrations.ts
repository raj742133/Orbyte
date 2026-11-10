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
];
