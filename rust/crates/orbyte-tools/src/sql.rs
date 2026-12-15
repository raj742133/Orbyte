//! SQLTools extension: SQLite databases from the project, opened read-only, so a query can never change them.
use once_cell::sync::Lazy;
use orbyte_core::{AppError, AppResult};
use regex::Regex;
use rusqlite::types::ValueRef;
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};

pub const MAX_ROWS: usize = 1000;

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SqlRequest {
    pub path: String,
    /// Required but nullable in the schema.
    #[serde(deserialize_with = "crate::nullable")]
    pub sql: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct SqlResult {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Value>>,
    pub truncated: bool,
    pub tables: Vec<String>,
}

static DB_EXT: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)\.(db|sqlite3?|db3)$").unwrap());

/// The handler's path policy: a relative path inside the open folder with a database extension, else
/// `PATH_REJECTED`. A path whose real location (symlinks resolved) leaves the folder is rejected too.
pub fn resolve_db_path(root: Option<&Path>, path: &str) -> AppResult<PathBuf> {
    let reject = || AppError::path_rejected("Not a database file in this project");
    let Some(root) = root else { return Err(reject()) };
    if path.is_empty() || path.chars().count() > 1024 || crate::has_parent_segment(path) || crate::is_absolute_like(path) || !DB_EXT.is_match(path) {
        return Err(reject());
    }
    let file = root.join(path);
    if let (Ok(real), Ok(real_root)) = (file.canonicalize(), root.canonicalize()) {
        if !real.starts_with(&real_root) {
            return Err(reject());
        }
    }
    Ok(file)
}

fn cell(v: ValueRef<'_>) -> Value {
    match v {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(i) => Value::from(i),
        ValueRef::Real(f) => serde_json::Number::from_f64(f).map(Value::Number).unwrap_or(Value::Null),
        ValueRef::Text(t) => Value::String(String::from_utf8_lossy(t).into_owned()),
        ValueRef::Blob(b) => Value::String(format!("<{} bytes>", b.len())),
    }
}

/// Runs SQL on a database file opened read-only: a statement that writes fails. Errors are plain failures in TS
/// (shown as "Internal error").
pub fn query_sqlite(file: &Path, sql: Option<&str>) -> AppResult<SqlResult> {
    if sql.is_some_and(|s| s.chars().count() > 100_000) {
        return Err(AppError::validation("Invalid request at sql: too long"));
    }
    // No SQLITE_OPEN_URI: the path is a plain file name, never a `file:` URI with options.
    let db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX).map_err(AppError::internal)?;
    let tables: Vec<String> = {
        let mut st = db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name").map_err(AppError::internal)?;
        let names = st.query_map([], |r| r.get::<_, String>(0)).map_err(AppError::internal)?;
        names.collect::<Result<_, _>>().map_err(AppError::internal)?
    };
    let Some(sql) = sql.filter(|s| !s.trim().is_empty()) else {
        return Ok(SqlResult { columns: vec![], rows: vec![], truncated: false, tables });
    };
    let mut st = db.prepare(sql).map_err(AppError::internal)?;
    let columns: Vec<String> = st.column_names().into_iter().map(String::from).collect();
    let n = columns.len();
    let mut rows = Vec::new();
    let mut truncated = false;
    let mut q = st.query([]).map_err(AppError::internal)?;
    while let Some(r) = q.next().map_err(AppError::internal)? {
        if rows.len() >= MAX_ROWS {
            truncated = true;
            break;
        }
        let mut row = Vec::with_capacity(n);
        for i in 0..n {
            row.push(cell(r.get_ref(i).map_err(AppError::internal)?));
        }
        rows.push(row);
    }
    Ok(SqlResult { columns, rows, truncated, tables })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn make_db(dir: &Path) -> PathBuf {
        let file = dir.join("app.db");
        let db = Connection::open(&file).unwrap();
        db.execute_batch("CREATE TABLE users (id INTEGER, name TEXT, pic BLOB); INSERT INTO users VALUES (1, 'Ada', x'0102'), (2, NULL, NULL); CREATE VIEW v AS SELECT id FROM users;").unwrap();
        file
    }

    #[test]
    fn lists_tables_runs_a_query_and_refuses_writes() {
        let d = tempfile::tempdir().unwrap();
        let file = make_db(d.path());
        assert_eq!(query_sqlite(&file, None).unwrap(), SqlResult { columns: vec![], rows: vec![], truncated: false, tables: vec!["users".into(), "v".into()] });
        assert_eq!(query_sqlite(&file, Some("SELECT * FROM users ORDER BY id")).unwrap().rows, vec![vec![json!(1), json!("Ada"), json!("<2 bytes>")], vec![json!(2), Value::Null, Value::Null]]);
        assert!(query_sqlite(&file, Some("INSERT INTO users VALUES (3, 'x', NULL)")).is_err());
        assert!(query_sqlite(&file, Some("DROP TABLE users")).is_err());
        assert_eq!(query_sqlite(&file, Some("SELECT count(*) AS n FROM users")).unwrap().rows, vec![vec![json!(2)]]);
        assert_eq!(query_sqlite(&file, Some("SELECT count(*) AS n FROM users")).unwrap().columns, vec!["n".to_string()]);
    }

    #[test]
    fn caps_rows_at_1000() {
        let d = tempfile::tempdir().unwrap();
        let file = make_db(d.path());
        let r = query_sqlite(&file, Some("WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c LIMIT 1500) SELECT x FROM c")).unwrap();
        assert_eq!(r.rows.len(), 1000);
        assert!(r.truncated);
        let r = query_sqlite(&file, Some("WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c LIMIT 1000) SELECT x FROM c")).unwrap();
        assert!(!r.truncated);
    }

    #[test]
    fn path_policy() {
        let d = tempfile::tempdir().unwrap();
        let root = d.path();
        assert!(resolve_db_path(Some(root), "app.db").is_ok());
        assert!(resolve_db_path(Some(root), "data/x.SQLITE3").is_ok());
        for bad in ["", "../x.db", "a/../../x.db", "/etc/x.db", "C:\\x.db", "notes.txt", "x.db.txt"] {
            assert_eq!(resolve_db_path(Some(root), bad).unwrap_err().code, orbyte_core::ErrorCode::PathRejected, "{bad}");
        }
        assert_eq!(resolve_db_path(None, "app.db").unwrap_err().message, "Not a database file in this project");
    }

    #[tokio::test]
    async fn handler_goes_through_the_router() {
        let d = tempfile::tempdir().unwrap();
        make_db(d.path());
        let mut r = orbyte_core::Router::new();
        crate::register(&mut r);
        let s = orbyte_core::Services::for_tests();
        s.set_root("p1", Some(d.path().to_path_buf()));
        let v = r.dispatch(&s, "tools:sql", true, json!({ "projectId": "p1", "path": "app.db", "sql": "SELECT name FROM users WHERE id = 1" })).await;
        assert_eq!(v, json!({ "ok": true, "data": { "columns": ["name"], "rows": [["Ada"]], "truncated": false, "tables": ["users", "v"] } }));
        let v = r.dispatch(&s, "tools:sql", true, json!({ "projectId": "p1", "path": "app.db" })).await;
        assert_eq!(v["code"], "VALIDATION", "sql is required (nullable, not optional)");
        let v = r.dispatch(&s, "tools:sql", true, json!({ "path": "app.db", "sql": null })).await;
        assert_eq!(v["code"], "PATH_REJECTED", "no folder open for the default project");
        let v = r.dispatch(&s, "tools:sql", true, json!({ "projectId": "p1", "path": "app.db", "sql": "DELETE FROM users" })).await;
        assert_eq!(v["code"], "INTERNAL");
    }
}
