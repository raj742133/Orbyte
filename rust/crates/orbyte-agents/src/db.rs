//! This crate's own connection to the app database (`<userData>/orbyte.sqlite`, created and migrated by the
//! persistence crate). Opened lazily on first use and never created here: when the file is missing or cannot be
//! opened, callers see the same "unavailable" errors the TS code raises when `store.db` is null. In safe mode the
//! file is opened read-only, like the Electron app (history reads still work, writes fail).
use orbyte_core::{AppError, ErrorCode, Services};
use parking_lot::Mutex;
use rusqlite::{Connection, OpenFlags};
use std::path::PathBuf;
use std::sync::Arc;

pub const DB_FILE: &str = "orbyte.sqlite";

pub struct Db {
    path: PathBuf,
    read_only: bool,
    conn: Mutex<Option<Connection>>,
}

impl Db {
    pub fn new(path: PathBuf, read_only: bool) -> Self {
        Self { path, read_only, conn: Mutex::new(None) }
    }

    /// The shared connection of a services instance.
    pub fn of(services: &Services) -> Arc<Db> {
        let path = services.user_data.join(DB_FILE);
        let ro = services.safe_mode();
        services.singleton("agents:db", move || Db::new(path, ro))
    }

    fn open(&self) -> Option<Connection> {
        if !self.path.is_file() {
            return None;
        }
        let flags = if self.read_only { OpenFlags::SQLITE_OPEN_READ_ONLY } else { OpenFlags::SQLITE_OPEN_READ_WRITE } | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let c = Connection::open_with_flags(&self.path, flags).ok()?;
        let _ = c.busy_timeout(std::time::Duration::from_millis(2000));
        let _ = c.execute_batch("PRAGMA foreign_keys = ON;");
        Some(c)
    }

    /// True when a connection is (or can be) open.
    pub fn available(&self) -> bool {
        let mut g = self.conn.lock();
        if g.is_none() {
            *g = self.open();
        }
        g.is_some()
    }

    /// Runs `f` with the connection, or fails with `SAFE_MODE` + `unavailable` (the TS `need()`).
    pub fn with<T>(&self, unavailable: &str, f: impl FnOnce(&mut Connection) -> Result<T, AppError>) -> Result<T, AppError> {
        let mut g = self.conn.lock();
        if g.is_none() {
            *g = self.open();
        }
        match g.as_mut() {
            Some(c) => f(c),
            None => Err(AppError::new(ErrorCode::SafeMode, unavailable)),
        }
    }

    /// Like `with`, but `None` when there is no database (the TS `if (!db) return ...` paths).
    pub fn try_with<T>(&self, f: impl FnOnce(&mut Connection) -> T) -> Option<T> {
        let mut g = self.conn.lock();
        if g.is_none() {
            *g = self.open();
        }
        g.as_mut().map(f)
    }
}

pub fn sql_err(e: rusqlite::Error) -> AppError {
    AppError::internal(e)
}

/// The tables this crate reads and writes, as the persistence migrations create them (v2, v3, v4, v5 title, v8, v9).
/// Used by tests only: production databases are created and migrated by the persistence crate.
#[cfg(test)]
pub const TEST_SCHEMA: &str = r#"
CREATE TABLE providers (id TEXT PRIMARY KEY, label TEXT NOT NULL, kind TEXT NOT NULL, target TEXT NOT NULL, secret_ref_id TEXT,
  billing TEXT NOT NULL, privacy TEXT NOT NULL, latency_ms INTEGER, enabled INTEGER NOT NULL, capabilities_json TEXT NOT NULL,
  created_at INTEGER NOT NULL) STRICT;
CREATE TABLE tasks (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, mode TEXT NOT NULL, status TEXT NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, schema_version INTEGER NOT NULL,
  task_id TEXT NOT NULL REFERENCES tasks(id), agent_id TEXT NOT NULL, timestamp INTEGER NOT NULL, type TEXT NOT NULL,
  summary TEXT NOT NULL, payload_json TEXT NOT NULL, artifact_id TEXT) STRICT;
CREATE INDEX events_task ON events(task_id, seq);
CREATE TRIGGER events_no_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
CREATE TABLE patch_artifacts (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), path TEXT NOT NULL,
  base_hash TEXT, new_hash TEXT NOT NULL, diff TEXT NOT NULL, state TEXT NOT NULL, created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL) STRICT;
CREATE TABLE purge_gate (task_id TEXT PRIMARY KEY) STRICT;
CREATE TRIGGER events_no_delete BEFORE DELETE ON events
  WHEN NOT EXISTS (SELECT 1 FROM purge_gate WHERE task_id = OLD.task_id)
  BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
ALTER TABLE tasks ADD COLUMN title TEXT;
CREATE TABLE task_checkpoints (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, seq INTEGER NOT NULL, path TEXT NOT NULL,
  before_content TEXT, new_hash TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT;
CREATE INDEX task_checkpoints_task ON task_checkpoints (task_id, seq);
CREATE TABLE proof_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, started_at INTEGER NOT NULL,
  verdict TEXT NOT NULL, result_json TEXT NOT NULL) STRICT;
CREATE INDEX proof_runs_project ON proof_runs (project_id, id);
"#;

/// Creates a migrated test database at `<user_data>/orbyte.sqlite`.
#[cfg(test)]
pub fn create_test_db(user_data: &std::path::Path) {
    let c = Connection::open(user_data.join(DB_FILE)).unwrap();
    c.execute_batch("PRAGMA journal_mode = WAL;").unwrap();
    c.execute_batch(TEST_SCHEMA).unwrap();
}
