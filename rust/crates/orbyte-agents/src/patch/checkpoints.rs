//! Undo checkpoints (patch/checkpoints.ts): prior file contents of applied patches, persisted in `task_checkpoints`
//! so Undo survives a restart. Revert is the same compare-and-swap as `PatchEngine::revert` (workspace path policy).
use crate::agent::runtime::is_sensitive_path;
use crate::db::Db;
use crate::util::{new_id, now_ms};
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use regex::Regex;
use rusqlite::params;
use std::collections::HashMap;
use std::sync::Arc;

pub const MAX_CHECKPOINT_BYTES: usize = 1024 * 1024;
pub const MAX_TASK_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_TASK_ROWS: usize = 200;

#[derive(Debug, Clone, PartialEq)]
pub struct Checkpoint {
    pub id: String,
    pub task_id: String,
    pub seq: i64,
    pub path: String,
    pub before: Option<String>,
    pub new_hash: String,
    pub persisted: bool,
    /// When the change was applied (ms). Lets "revert to before this message" pick the later checkpoints.
    pub created_at: i64,
}

static HASH: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[0-9a-f]{64}$").unwrap());

pub struct CheckpointStore {
    db: Option<Arc<Db>>,
    /// This run's unpersisted rows.
    mem: Mutex<HashMap<String, Vec<Checkpoint>>>,
}

impl CheckpointStore {
    pub fn new(db: Option<Arc<Db>>) -> Self {
        Self { db, mem: Mutex::new(HashMap::new()) }
    }

    fn from_db(&self, task_id: &str) -> Vec<Checkpoint> {
        let Some(db) = &self.db else { return vec![] };
        db.try_with(|c| {
            let Ok(mut st) = c.prepare("SELECT id, task_id, seq, path, before_content, new_hash, created_at FROM task_checkpoints WHERE task_id = ? ORDER BY seq") else { return vec![] };
            let rows = st.query_map([task_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?, r.get::<_, String>(3)?, r.get::<_, Option<String>>(4)?, r.get::<_, String>(5)?, r.get::<_, i64>(6)?)));
            let Ok(rows) = rows else { return vec![] };
            rows.flatten()
                // A damaged row is ignored, never trusted.
                .filter(|(id, tid, seq, path, before, hash, _)| {
                    (1..=100).contains(&id.len()) && (1..=100).contains(&tid.len()) && *seq >= 0 && (1..=4096).contains(&path.chars().count()) && before.as_ref().map(|b| b.chars().count() <= MAX_CHECKPOINT_BYTES * 4).unwrap_or(true) && HASH.is_match(hash)
                })
                .map(|(id, task_id, seq, path, before, new_hash, created_at)| Checkpoint { id, task_id, seq, path, before, new_hash, persisted: true, created_at })
                .collect()
        })
        .unwrap_or_default()
    }

    fn all(&self, task_id: &str) -> Vec<Checkpoint> {
        let mut v = self.from_db(task_id);
        v.extend(self.mem.lock().get(task_id).cloned().unwrap_or_default());
        v.sort_by_key(|c| c.seq);
        v
    }

    fn trim(&self, task_id: &str) {
        let Some(db) = &self.db else { return };
        db.try_with(|c| {
            let rows: Vec<(String, Option<String>)> = match c.prepare("SELECT id, before_content FROM task_checkpoints WHERE task_id = ? ORDER BY seq DESC") {
                Ok(mut st) => st.query_map([task_id], |r| Ok((r.get(0)?, r.get(1)?))).map(|it| it.flatten().collect()).unwrap_or_default(),
                Err(_) => vec![],
            };
            let mut total = 0usize;
            for (i, (id, before)) in rows.iter().enumerate() {
                total += before.as_ref().map(String::len).unwrap_or(0);
                if i >= MAX_TASK_ROWS || total > MAX_TASK_BYTES {
                    let _ = c.execute("DELETE FROM task_checkpoints WHERE id = ?", [id]);
                }
            }
        });
    }

    /// Records a checkpoint. Returns whether it was persisted (false: kept for this run only).
    pub fn add(&self, task_id: &str, path: &str, before: Option<&str>, new_hash: &str) -> bool {
        let seq = self.all(task_id).iter().map(|c| c.seq).max().unwrap_or(-1) + 1;
        let eligible = self.db.is_some() && !is_sensitive_path(path) && before.map(str::len).unwrap_or(0) <= MAX_CHECKPOINT_BYTES;
        let created_at = now_ms();
        let mut cp = Checkpoint { id: new_id(), task_id: task_id.into(), seq, path: path.into(), before: before.map(str::to_string), new_hash: new_hash.into(), persisted: false, created_at };
        if eligible {
            let ok = self
                .db
                .as_ref()
                .and_then(|db| {
                    db.try_with(|c| {
                        c.execute(
                            "INSERT INTO task_checkpoints (id, task_id, seq, path, before_content, new_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                            params![cp.id, task_id, seq, path, before, new_hash, created_at],
                        )
                        .is_ok()
                    })
                })
                .unwrap_or(false);
            if ok {
                cp.persisted = true;
                self.trim(task_id);
            }
        }
        let persisted = cp.persisted;
        if !persisted {
            self.mem.lock().entry(task_id.into()).or_default().push(cp);
        }
        persisted
    }

    /// Newest first.
    pub fn list(&self, task_id: &str) -> Vec<Checkpoint> {
        let mut v = self.all(task_id);
        v.reverse();
        v
    }

    pub fn remove(&self, id: &str) {
        for v in self.mem.lock().values_mut() {
            v.retain(|c| c.id != id);
        }
        if let Some(db) = &self.db {
            db.try_with(|c| {
                let _ = c.execute("DELETE FROM task_checkpoints WHERE id = ?", [id]);
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::patch::engine::revert_file;
    use crate::ws::Workspace;

    #[tokio::test]
    async fn persists_lists_newest_first_and_reverts() {
        let d = tempfile::tempdir().unwrap();
        crate::db::create_test_db(d.path());
        let db = Arc::new(Db::new(d.path().join(crate::db::DB_FILE), false));
        let store = CheckpointStore::new(Some(db.clone()));
        let w = tempfile::tempdir().unwrap();
        let ws = Workspace::open(w.path()).unwrap();
        let h1 = ws.write("a.txt", "v1", None).unwrap();
        assert!(store.add("t", "a.txt", None, &h1));
        let h2 = ws.write("a.txt", "v2", Some(&h1)).unwrap();
        assert!(store.add("t", "a.txt", Some("v1"), &h2));
        // Sensitive paths stay in memory only.
        assert!(!store.add("t", "package.json", Some("{}"), &h2));
        let again = CheckpointStore::new(Some(db));
        let list = again.list("t");
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].before.as_deref(), Some("v1"));
        revert_file(&ws, &list[0].path, list[0].before.as_deref(), &list[0].new_hash).await.unwrap();
        assert_eq!(std::fs::read_to_string(w.path().join("a.txt")).unwrap(), "v1");
        again.remove(&list[0].id);
        assert_eq!(again.list("t").len(), 1);
        assert_eq!(store.list("t").len(), 2); // its memory row for package.json is still there
        // A file edited since is left alone.
        std::fs::write(w.path().join("a.txt"), "user edit").unwrap();
        let cp = &again.list("t")[0];
        assert_eq!(revert_file(&ws, &cp.path, cp.before.as_deref(), &cp.new_hash).await.unwrap_err().code, orbyte_core::ErrorCode::Conflict);
    }

    #[test]
    fn without_a_database_everything_stays_in_memory() {
        let s = CheckpointStore::new(None);
        assert!(!s.add("t", "a", None, &"0".repeat(64)));
        assert_eq!(s.list("t").len(), 1);
    }
}
