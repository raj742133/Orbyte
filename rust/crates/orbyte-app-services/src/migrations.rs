//! Ordered schema migrations (port of `persistence/migrations.ts`, same SQL). Append only; never edit a shipped one.

#[derive(Debug, Clone, Copy)]
pub struct Migration {
    pub version: i64,
    pub name: &'static str,
    pub sql: &'static str,
}

pub const MIGRATIONS: &[Migration] = &[
    Migration {
        version: 1,
        name: "settings_and_secret_refs",
        sql: r#"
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
    "#,
    },
    Migration {
        version: 2,
        name: "providers",
        sql: r#"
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
    "#,
    },
    Migration {
        version: 3,
        name: "flight_recorder",
        sql: r#"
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
    "#,
    },
    Migration {
        version: 4,
        name: "flight_recorder_task_delete",
        sql: r#"
      CREATE TABLE purge_gate (task_id TEXT PRIMARY KEY) STRICT;
      DROP TRIGGER events_no_delete;
      CREATE TRIGGER events_no_delete BEFORE DELETE ON events
        WHEN NOT EXISTS (SELECT 1 FROM purge_gate WHERE task_id = OLD.task_id)
        BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
    "#,
    },
    Migration {
        version: 5,
        name: "task_title",
        sql: r#"ALTER TABLE tasks ADD COLUMN title TEXT;"#,
    },
    Migration {
        version: 6,
        name: "universal_context",
        sql: r#"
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
    "#,
    },
    Migration {
        version: 7,
        name: "context_projection",
        sql: r#"
      CREATE TABLE context_projection (
        project_id TEXT NOT NULL,
        target TEXT NOT NULL,
        body_sha TEXT NOT NULL,
        written_at INTEGER NOT NULL,
        PRIMARY KEY (project_id, target)
      ) STRICT;
    "#,
    },
    Migration {
        version: 8,
        name: "task_checkpoints",
        sql: r#"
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
    "#,
    },
    Migration {
        version: 9,
        name: "proof_runs",
        sql: r#"
      CREATE TABLE proof_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        verdict TEXT NOT NULL,
        result_json TEXT NOT NULL
      ) STRICT;
      CREATE INDEX proof_runs_project ON proof_runs (project_id, id);
    "#,
    },
];
