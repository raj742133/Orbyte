//! Project memory (`context:*`), Agent Skills (`skills:*`), Mission Control (`missions:*`), the AI commit message
//! (`scm:draftCommit`) and inline completion (`ai:complete`): the Rust twin of `src/main/context`, `src/main/skills`,
//! `src/main/mission`, `src/main/scm-draft.ts` and `src/main/inline-complete.ts`.
//!
//! Model calls go through `Services::models()` (`isolated: true` for one-shot drafts, `isolated: false` + `cwd` for
//! agent runs). Native yes/no dialogs go through `Shell::window("confirm", {...})`, which must answer `true` for yes.
use orbyte_core::{AppError, AppResult, Ctx, ErrorCode, Router, Services};
use parking_lot::{Mutex, RwLock};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use std::sync::Arc;

pub mod context;
pub mod inline_complete;
pub mod mcp_memory;
pub mod mission;
pub mod scm_draft;
pub mod skills;
pub mod ws;

/// Adds every channel of this crate.
pub fn register(r: &mut Router) {
    context::handlers::register(r);
    skills::register(r);
    mission::register(r);
    scm_draft::register(r);
    inline_complete::register(r);
}

/// Nothing runs in the background until a channel is used.
pub fn init(_services: &Arc<Services>) {}

pub(crate) fn sha256_hex(b: impl AsRef<[u8]>) -> String {
    hex::encode(Sha256::digest(b.as_ref()))
}

pub(crate) fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// `\r\n` → `\n`.
pub(crate) fn lf(s: &str) -> String {
    s.replace("\r\n", "\n")
}

/// Cuts to at most `n` chars (not bytes), like JS `slice(0, n)` for BMP text.
pub(crate) fn clip_chars(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

pub(crate) fn char_len(s: &str) -> usize {
    s.chars().count()
}

/// A native yes/no owned by the app (Electron's `dialog.showMessageBox`). The app crate answers
/// `Shell::window("confirm", { type, message, detail, buttons })` with `true` for the first button.
/// Anything else (no window, cancelled, an error) is a no.
pub(crate) async fn confirm(ctx: &Ctx, kind: &str, message: &str, detail: &str, yes: &str) -> bool {
    let arg = json!({ "type": kind, "message": message, "detail": detail, "buttons": [yes, "Cancel"], "defaultId": 1, "cancelId": 1 });
    matches!(ctx.services.shell().window("confirm", arg), Ok(Value::Bool(true)))
}

/// `~/.claude`. Tests point it elsewhere with [`set_claude_home`].
pub fn claude_home(services: &Services) -> PathBuf {
    if let Some(p) = services.singleton("context:claude-home", || RwLock::new(None::<PathBuf>)).read().clone() {
        return p;
    }
    home_dir().join(".claude")
}

/// Overrides `~/.claude` for this `Services` (tests and E2E).
pub fn set_claude_home(services: &Services, dir: Option<PathBuf>) {
    *services.singleton("context:claude-home", || RwLock::new(None::<PathBuf>)).write() = dir;
}

fn home_dir() -> PathBuf {
    orbyte_core::process::home_dir().unwrap_or_else(|| PathBuf::from("."))
}

// ---- the app database (same file and tables as the Electron app; migrations are owned by the persistence crate) ----

pub(crate) type Db = Arc<Mutex<rusqlite::Connection>>;

/// The shared connection to `<userData>/orbyte.sqlite`, opened on first use.
pub(crate) fn db(services: &Services) -> AppResult<Db> {
    let slot = services.singleton("context:db", || Mutex::new(None::<Db>));
    let mut g = slot.lock();
    if let Some(d) = g.as_ref() {
        return Ok(d.clone());
    }
    let conn = rusqlite::Connection::open(services.user_data.join("orbyte.sqlite")).map_err(AppError::internal)?;
    conn.busy_timeout(std::time::Duration::from_millis(2000)).map_err(AppError::internal)?;
    #[cfg(test)]
    test_schema(&conn);
    let d: Db = Arc::new(Mutex::new(conn));
    *g = Some(d.clone());
    Ok(d)
}

/// The tables this crate reads and writes (copied from `src/main/persistence/migrations.ts`), for tests only.
#[cfg(test)]
pub(crate) fn test_schema(conn: &rusqlite::Connection) {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS providers (id TEXT PRIMARY KEY, label TEXT NOT NULL, kind TEXT NOT NULL, target TEXT NOT NULL,
           secret_ref_id TEXT, billing TEXT NOT NULL, privacy TEXT NOT NULL, latency_ms INTEGER, enabled INTEGER NOT NULL,
           capabilities_json TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT;
         CREATE TABLE IF NOT EXISTS context_projects (project_id TEXT PRIMARY KEY, root_key TEXT NOT NULL, enabled INTEGER NOT NULL, created_at INTEGER NOT NULL) STRICT;
         CREATE TABLE IF NOT EXISTS context_approved (project_id TEXT NOT NULL, file TEXT NOT NULL, sha256 TEXT NOT NULL, approved_at INTEGER NOT NULL,
           source TEXT NOT NULL, task_id TEXT, PRIMARY KEY (project_id, file, sha256)) STRICT;
         CREATE TABLE IF NOT EXISTS context_snapshots (project_id TEXT NOT NULL, file TEXT NOT NULL, sha256 TEXT NOT NULL, content TEXT NOT NULL,
           approved_at INTEGER NOT NULL, source TEXT NOT NULL, PRIMARY KEY (project_id, file, sha256)) STRICT;
         CREATE TABLE IF NOT EXISTS context_proposals (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, file TEXT NOT NULL, base_sha TEXT,
           new_sha TEXT NOT NULL, content TEXT NOT NULL, diff TEXT NOT NULL, source TEXT NOT NULL, task_id TEXT, redacted INTEGER NOT NULL,
           state TEXT NOT NULL, note TEXT, created_at INTEGER NOT NULL, decided_at INTEGER) STRICT;
         CREATE TABLE IF NOT EXISTS context_write_intents (proposal_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, file TEXT NOT NULL,
           new_sha TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT;
         CREATE TABLE IF NOT EXISTS context_projection (project_id TEXT NOT NULL, target TEXT NOT NULL, body_sha TEXT NOT NULL,
           written_at INTEGER NOT NULL, PRIMARY KEY (project_id, target)) STRICT;",
    )
    .expect("test schema");
}

/// A stored provider, read from the `providers` table (owned by the providers crate).
#[derive(Debug, Clone)]
pub(crate) struct ProviderInfo {
    pub id: String,
    pub label: String,
    pub kind: String,
    pub billing: String,
    pub enabled: bool,
}

pub(crate) fn provider(services: &Services, id: &str) -> Option<ProviderInfo> {
    let d = db(services).ok()?;
    let c = d.lock();
    c.query_row("SELECT id, label, kind, billing, enabled FROM providers WHERE id = ?", [id], |r| {
        Ok(ProviderInfo { id: r.get(0)?, label: r.get(1)?, kind: r.get(2)?, billing: r.get(3)?, enabled: r.get::<_, i64>(4)? == 1 })
    })
    .ok()
}

pub(crate) fn providers(services: &Services) -> Vec<ProviderInfo> {
    let Ok(d) = db(services) else { return vec![] };
    let c = d.lock();
    let Ok(mut st) = c.prepare("SELECT id, label, kind, billing, enabled FROM providers ORDER BY created_at, id") else { return vec![] };
    st.query_map([], |r| Ok(ProviderInfo { id: r.get(0)?, label: r.get(1)?, kind: r.get(2)?, billing: r.get(3)?, enabled: r.get::<_, i64>(4)? == 1 }))
        .map(|rows| rows.filter_map(Result::ok).collect())
        .unwrap_or_default()
}

pub(crate) fn sql_err(e: rusqlite::Error) -> AppError {
    AppError::internal(e)
}

pub(crate) fn validation(msg: impl Into<String>) -> AppError {
    AppError::new(ErrorCode::Validation, msg)
}

#[cfg(test)]
pub(crate) mod testutil {
    use super::*;
    use orbyte_core::{ModelRequest, ModelRunner, Shell};
    use std::path::Path;

    /// A model that answers from a closure and records every request.
    pub struct FakeModels {
        pub calls: Mutex<Vec<ModelRequest>>,
        pub reply: Box<dyn Fn(&ModelRequest) -> AppResult<String> + Send + Sync>,
        pub delay_ms: u64,
    }
    impl FakeModels {
        pub fn new(f: impl Fn(&ModelRequest) -> AppResult<String> + Send + Sync + 'static) -> Arc<Self> {
            Arc::new(Self { calls: Mutex::new(vec![]), reply: Box::new(f), delay_ms: 0 })
        }
        pub fn slow(ms: u64, f: impl Fn(&ModelRequest) -> AppResult<String> + Send + Sync + 'static) -> Arc<Self> {
            Arc::new(Self { calls: Mutex::new(vec![]), reply: Box::new(f), delay_ms: ms })
        }
    }
    #[async_trait::async_trait]
    impl ModelRunner for FakeModels {
        async fn complete(&self, req: ModelRequest, cancel: orbyte_core::CancellationToken) -> AppResult<String> {
            self.calls.lock().push(req.clone());
            if self.delay_ms > 0 {
                tokio::select! {
                    _ = tokio::time::sleep(std::time::Duration::from_millis(self.delay_ms)) => {}
                    _ = cancel.cancelled() => return Err(AppError::new(ErrorCode::ProviderFailed, "Cancelled")),
                }
            }
            (self.reply)(&req)
        }
    }

    /// Answers every confirm with `yes` and records the requests.
    pub struct YesShell {
        pub yes: bool,
        pub asked: Mutex<Vec<Value>>,
    }
    impl YesShell {
        pub fn new(yes: bool) -> Arc<Self> {
            Arc::new(Self { yes, asked: Mutex::new(vec![]) })
        }
    }
    #[async_trait::async_trait]
    impl Shell for YesShell {
        async fn pick_folder(&self) -> Option<PathBuf> {
            None
        }
        fn open_external(&self, _url: &str) -> AppResult<()> {
            Ok(())
        }
        fn reveal(&self, _path: &Path) -> AppResult<()> {
            Ok(())
        }
        fn window(&self, action: &str, arg: Value) -> AppResult<Value> {
            assert_eq!(action, "confirm");
            self.asked.lock().push(arg);
            Ok(Value::Bool(self.yes))
        }
    }

    pub fn add_provider(s: &Services, id: &str, label: &str, kind: &str) {
        let d = db(s).unwrap();
        d.lock()
            .execute(
                "INSERT INTO providers (id, label, kind, target, billing, privacy, enabled, capabilities_json, created_at) VALUES (?, ?, ?, 'x', 'subscription', 'local', 1, '{}', ?)",
                rusqlite::params![id, label, kind, now_ms()],
            )
            .unwrap();
    }

    pub fn remove_provider(s: &Services, id: &str) {
        db(s).unwrap().lock().execute("DELETE FROM providers WHERE id = ?", [id]).unwrap();
    }

    pub fn router() -> Router {
        let mut r = Router::new();
        register(&mut r);
        r
    }

    /// A canonical temp folder (so the workspace root equals its realpath).
    pub fn tempdir() -> tempfile::TempDir {
        tempfile::tempdir().unwrap()
    }
    pub fn canon(p: &Path) -> PathBuf {
        crate::ws::canonical(p).unwrap()
    }
}

#[cfg(test)]
mod contract_tests {
    use super::*;

    #[test]
    fn registers_every_assigned_channel_with_the_contract_permission() {
        let r = testutil::router();
        let contract: Value = serde_json::from_str(orbyte_core::CONTRACT_JSON).unwrap();
        let mine = |n: &str| n.starts_with("context:") || n.starts_with("skills:") || n.starts_with("missions:") || n == "scm:draftCommit" || n == "scm:draftCancel" || n == "ai:complete" || n == "ai:completeCancel";
        let mut want = 0;
        for c in contract["channels"].as_array().unwrap() {
            let name = c["name"].as_str().unwrap();
            if mine(name) {
                want += 1;
                assert!(r.has(name), "missing {name}");
            }
        }
        assert_eq!(want, 22 + 14 + 11 + 2 + 2);
        assert_eq!(r.channels().count(), want);
    }

    #[tokio::test]
    async fn write_channels_are_refused_in_safe_mode_by_the_router() {
        let r = testutil::router();
        let s = Services::for_tests();
        s.set_safe_mode(true);
        let v = r.dispatch(&s, "context:init", true, Value::Null).await;
        assert_eq!(v["code"], "SAFE_MODE");
        let v = r.dispatch(&s, "context:status", true, Value::Null).await;
        assert_eq!(v["ok"], true);
        assert_eq!(v["data"]["mode"], "none");
    }
}
