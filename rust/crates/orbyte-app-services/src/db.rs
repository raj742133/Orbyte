//! SQLite wrapper (port of `persistence/db.ts`): read-only integrity check, backup before migrating, transactional
//! migrations, read-only safe mode. Same file (`orbyte.sqlite`) and schema as the Electron app.
use crate::migrations::{Migration, MIGRATIONS};
use rusqlite::{Connection, OpenFlags};
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub const MAX_BACKUPS: usize = 5;
pub const DB_FILE: &str = "orbyte.sqlite";
pub const BACKUPS_DIR: &str = "backups";

/// The shared connection. `None` when the file could not be opened at all (safe mode).
pub type Db = Arc<parking_lot::Mutex<Option<Connection>>>;

pub struct OpenResult {
    pub db: Option<Connection>,
    pub safe_mode: bool,
    pub safe_mode_reason: Option<String>,
    pub backup_path: Option<PathBuf>,
    pub version: i64,
}

pub struct OpenOptions<'a> {
    pub file: PathBuf,
    pub backups_dir: PathBuf,
    pub migrations: Option<&'a [Migration]>,
    pub now: Option<&'a dyn Fn() -> i64>,
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// Runs a statement that may return rows (most PRAGMAs do) and drains them.
pub fn pragma(db: &Connection, sql: &str) -> rusqlite::Result<()> {
    let mut stmt = db.prepare(sql)?;
    let mut rows = stmt.query([])?;
    while rows.next()?.is_some() {}
    Ok(())
}

fn current_version(db: &Connection) -> rusqlite::Result<i64> {
    db.query_row("SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations", [], |r| r.get(0))
}

fn integrity_ok(db: &Connection) -> rusqlite::Result<bool> {
    let v: Option<String> = db.query_row("PRAGMA quick_check", [], |r| r.get(0)).map(Some).or_else(|e| match e {
        rusqlite::Error::QueryReturnedNoRows => Ok(None),
        e => Err(e),
    })?;
    Ok(v.as_deref() == Some("ok"))
}

fn open_read_only(file: &Path) -> Option<Connection> {
    Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX).ok()
}

fn file_name(file: &Path) -> String {
    file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

/// Copies the DB (after a WAL checkpoint) into `backups_dir` and keeps only the newest `MAX_BACKUPS`.
pub fn backup_database(db: &Connection, file: &Path, backups_dir: &Path, stamp: i64, version: i64) -> Result<PathBuf, String> {
    std::fs::create_dir_all(backups_dir).map_err(|e| e.to_string())?;
    pragma(db, "PRAGMA wal_checkpoint(TRUNCATE)").map_err(|e| e.to_string())?;
    let base = file_name(file);
    let target = backups_dir.join(format!("{base}.{stamp}.v{version}.bak"));
    std::fs::copy(file, &target).map_err(|e| e.to_string())?;
    let prefix = format!("{base}.");
    let mut backups: Vec<(String, std::time::SystemTime)> = std::fs::read_dir(backups_dir)
        .map_err(|e| e.to_string())?
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let n = e.file_name().to_string_lossy().into_owned();
            if !(n.starts_with(&prefix) && n.ends_with(".bak")) {
                return None;
            }
            let t = e.metadata().and_then(|m| m.modified()).unwrap_or(std::time::UNIX_EPOCH);
            Some((n, t))
        })
        .collect();
    backups.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| b.0.cmp(&a.0)));
    for (f, _) in backups.iter().skip(MAX_BACKUPS) {
        let _ = std::fs::remove_file(backups_dir.join(f));
    }
    Ok(target)
}

/// Removes one secret row from every backup copy, zeroes the freed pages and compacts the file, so a deleted
/// secret's ciphertext does not survive in `backups/`. Returns how many backups were rewritten.
pub fn scrub_backups(backups_dir: &Path, secret_id: &str) -> usize {
    let Ok(entries) = std::fs::read_dir(backups_dir) else { return 0 };
    let mut n = 0;
    for e in entries.filter_map(|e| e.ok()) {
        let name = e.file_name().to_string_lossy().into_owned();
        if !name.ends_with(".bak") {
            continue;
        }
        let path = e.path();
        let res = (|| -> rusqlite::Result<bool> {
            let db = Connection::open(&path)?;
            pragma(&db, "PRAGMA secure_delete = ON")?;
            let has: bool = db
                .query_row("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'secret_refs'", [], |_| Ok(true))
                .or_else(|e| if matches!(e, rusqlite::Error::QueryReturnedNoRows) { Ok(false) } else { Err(e) })?;
            if !has {
                return Ok(false);
            }
            db.execute("DELETE FROM secret_refs WHERE id = ?", [secret_id])?;
            pragma(&db, "PRAGMA wal_checkpoint(TRUNCATE)")?;
            db.execute_batch("VACUUM")?;
            drop(db);
            Ok(true)
        })();
        if let Ok(true) = res {
            n += 1;
        }
        // A backup opened read-write may leave empty -wal/-shm files behind.
        for s in ["-wal", "-shm"] {
            let mut p = path.clone().into_os_string();
            p.push(s);
            let _ = std::fs::remove_file(PathBuf::from(p));
        }
    }
    n
}

fn safe(db: Option<Connection>, reason: String, backup_path: Option<PathBuf>, version: i64) -> OpenResult {
    OpenResult { db, safe_mode: true, safe_mode_reason: Some(reason), backup_path, version }
}

pub fn open_database(opts: OpenOptions<'_>) -> OpenResult {
    let mut migrations: Vec<Migration> = opts.migrations.unwrap_or(MIGRATIONS).to_vec();
    migrations.sort_by_key(|m| m.version);
    let now = || opts.now.map(|f| f()).unwrap_or_else(now_ms);
    let file = &opts.file;
    let existed = std::fs::metadata(file).map(|m| m.len() > 0).unwrap_or(false);

    let opened = (|| -> Result<Connection, String> {
        // Health check read-only first, so a damaged file is never written to before safe mode.
        let mut checked = false;
        if existed {
            if let Some(ro) = open_read_only(file) {
                checked = true;
                let ok = integrity_ok(&ro).map_err(|e| e.to_string())?;
                drop(ro);
                if !ok {
                    return Err("integrity check failed".into());
                }
            }
        }
        if let Some(parent) = file.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let db = Connection::open(file).map_err(|e| e.to_string())?;
        if existed && !checked && !integrity_ok(&db).map_err(|e| e.to_string())? {
            return Err("integrity check failed".into());
        }
        // secure_delete: freed pages (e.g. a deleted secret's ciphertext) are zeroed instead of left in the free list.
        for p in ["PRAGMA journal_mode = WAL", "PRAGMA foreign_keys = ON", "PRAGMA busy_timeout = 2000", "PRAGMA secure_delete = ON"] {
            pragma(&db, p).map_err(|e| e.to_string())?;
        }
        db.execute_batch("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)")
            .map_err(|e| e.to_string())?;
        Ok(db)
    })();
    let db = match opened {
        Ok(db) => db,
        Err(e) => {
            return safe(None, format!("Database could not be opened ({e}). The file was left untouched: {}", file.display()), None, 0);
        }
    };

    let from = match current_version(&db) {
        Ok(v) => v,
        Err(e) => return safe(None, format!("Database could not be opened ({e}). The file was left untouched: {}", file.display()), None, 0),
    };
    let known = migrations.last().map(|m| m.version).unwrap_or(0);
    if from > known {
        drop(db);
        return safe(open_read_only(file), format!("Database schema v{from} is newer than this app supports (v{known})."), None, from);
    }
    let pending: Vec<&Migration> = migrations.iter().filter(|m| m.version > from).collect();
    let mut backup_path = None;
    if !pending.is_empty() && existed {
        match backup_database(&db, file, &opts.backups_dir, now(), from) {
            Ok(p) => backup_path = Some(p),
            Err(e) => {
                drop(db);
                return safe(open_read_only(file), format!("Backup before migration failed ({e}); no migration was run."), None, from);
            }
        }
    }

    let mut version = from;
    for m in pending {
        let res = (|| -> rusqlite::Result<()> {
            db.execute_batch("BEGIN IMMEDIATE")?;
            db.execute_batch(m.sql)?;
            db.execute("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)", rusqlite::params![m.version, m.name, now()])?;
            db.execute_batch("COMMIT")?;
            Ok(())
        })();
        if let Err(e) = res {
            let _ = db.execute_batch("ROLLBACK");
            drop(db);
            let backup = backup_path.as_ref().map(|p| format!(" Backup: {}", p.display())).unwrap_or_default();
            return safe(open_read_only(file), format!("Migration {} ({}) failed: {e}.{backup}", m.version, m.name), backup_path, version);
        }
        version = m.version;
    }
    OpenResult { db: Some(db), safe_mode: false, safe_mode_reason: None, backup_path, version }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp() -> tempfile::TempDir {
        tempfile::Builder::new().prefix("orbyte-db-").tempdir().unwrap()
    }
    fn open(dir: &Path, migrations: Option<&[Migration]>, backups: Option<&Path>, now: Option<&dyn Fn() -> i64>) -> OpenResult {
        let b = backups.map(Path::to_path_buf).unwrap_or_else(|| dir.join("backups"));
        open_database(OpenOptions { file: dir.join(DB_FILE), backups_dir: b, migrations, now })
    }
    fn tables(db: &Connection) -> Vec<String> {
        let mut s = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").unwrap();
        let v = s.query_map([], |r| r.get::<_, String>(0)).unwrap().map(|x| x.unwrap()).collect();
        v
    }
    fn latest() -> i64 {
        MIGRATIONS.last().unwrap().version
    }
    fn with(extra: Migration) -> Vec<Migration> {
        let mut v = MIGRATIONS.to_vec();
        v.push(extra);
        v
    }
    fn v2_ok() -> Migration {
        Migration { version: latest() + 1, name: "add_notes", sql: "CREATE TABLE notes (id INTEGER PRIMARY KEY) STRICT;" }
    }

    #[test]
    fn fresh_db_applies_all_migrations_without_backup() {
        let d = tmp();
        let r = open(d.path(), None, None, None);
        assert!(!r.safe_mode);
        assert_eq!(r.version, latest());
        assert!(r.backup_path.is_none());
        let t = tables(r.db.as_ref().unwrap());
        for x in ["schema_migrations", "settings", "secret_refs"] {
            assert!(t.contains(&x.to_string()));
        }
    }

    #[test]
    fn rerun_is_idempotent() {
        let d = tmp();
        drop(open(d.path(), None, None, None));
        let r = open(d.path(), None, None, None);
        assert!(!r.safe_mode && r.backup_path.is_none());
        assert_eq!(r.version, latest());
        let n: i64 = r.db.as_ref().unwrap().query_row("SELECT COUNT(*) FROM schema_migrations", [], |r| r.get(0)).unwrap();
        assert_eq!(n as usize, MIGRATIONS.len());
    }

    #[test]
    fn backs_up_before_pending_migration() {
        let d = tmp();
        drop(open(d.path(), None, None, None));
        let ms = with(v2_ok());
        let r = open(d.path(), Some(&ms), None, None);
        assert!(!r.safe_mode);
        assert_eq!(r.version, latest() + 1);
        let b = r.backup_path.unwrap();
        assert!(b.exists());
        assert!(b.to_string_lossy().ends_with(&format!(".v{}.bak", latest())));
    }

    #[test]
    fn failing_migration_rolls_back_into_read_only_safe_mode() {
        let d = tmp();
        let first = open(d.path(), None, None, None);
        first.db.as_ref().unwrap().execute("INSERT INTO settings VALUES ('theme', '\"dark\"', 1)", []).unwrap();
        drop(first);
        let bad = Migration { version: latest() + 1, name: "broken", sql: "CREATE TABLE half_done (id INTEGER) STRICT; THIS IS NOT SQL;" };
        let ms = with(bad);
        let r = open(d.path(), Some(&ms), None, None);
        assert!(r.safe_mode);
        assert_eq!(r.version, latest());
        assert!(r.safe_mode_reason.as_ref().unwrap().contains(&format!("Migration {} (broken) failed", latest() + 1)));
        assert!(r.backup_path.as_ref().unwrap().exists());
        let db = r.db.as_ref().unwrap();
        assert!(!tables(db).contains(&"half_done".to_string()));
        let v: String = db.query_row("SELECT value_json FROM settings WHERE key='theme'", [], |r| r.get(0)).unwrap();
        assert_eq!(v, "\"dark\"");
        let err = db.execute("INSERT INTO settings VALUES ('x', '1', 1)", []).unwrap_err().to_string();
        assert!(err.to_lowercase().contains("readonly"), "{err}");
    }

    #[test]
    fn corrupt_file_enters_safe_mode_untouched() {
        let d = tmp();
        let file = d.path().join(DB_FILE);
        std::fs::write(&file, "this is definitely not an sqlite database ".repeat(200)).unwrap();
        let r = open(d.path(), None, None, None);
        assert!(r.db.is_none() && r.safe_mode);
        assert_eq!(r.version, 0);
        assert!(r.safe_mode_reason.unwrap().contains("could not be opened"));
        let names: Vec<_> = std::fs::read_dir(d.path()).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(names, vec![std::ffi::OsString::from(DB_FILE)]);
    }

    #[test]
    fn damaged_db_checked_read_only_no_journal() {
        let d = tmp();
        let file = d.path().join(DB_FILE);
        let mut garbage = b"SQLite format 3\0".to_vec();
        garbage.extend(std::iter::repeat(0x5a).take(4080));
        std::fs::write(&file, &garbage).unwrap();
        let r = open(d.path(), None, None, None);
        assert!(r.safe_mode);
        drop(r);
        assert_eq!(std::fs::read(&file).unwrap(), garbage);
        for e in std::fs::read_dir(d.path()).unwrap() {
            let n = e.unwrap().file_name().to_string_lossy().into_owned();
            assert!(!n.ends_with("-wal") && !n.ends_with("-journal"), "{n}");
        }
    }

    #[test]
    fn newer_schema_is_read_only_safe_mode() {
        let d = tmp();
        let ms = with(v2_ok());
        drop(open(d.path(), Some(&ms), None, None));
        let r = open(d.path(), None, None, None);
        assert!(r.safe_mode);
        assert_eq!(r.version, latest() + 1);
        assert!(r.safe_mode_reason.unwrap().contains("newer than this app supports"));
        assert!(r.backup_path.is_none());
    }

    #[test]
    fn failed_backup_runs_no_migration() {
        let d = tmp();
        drop(open(d.path(), None, None, None));
        let not_a_dir = d.path().join("backups-is-a-file");
        std::fs::write(&not_a_dir, "x").unwrap();
        let ms = with(v2_ok());
        let r = open(d.path(), Some(&ms), Some(&not_a_dir), None);
        assert!(r.safe_mode);
        assert_eq!(r.version, latest());
        assert!(r.safe_mode_reason.unwrap().contains("Backup before migration failed"));
        assert!(!tables(r.db.as_ref().unwrap()).contains(&"notes".to_string()));
    }

    #[test]
    fn keeps_at_most_max_backups() {
        let d = tmp();
        drop(open(d.path(), None, None, None));
        for v in 2..=(MAX_BACKUPS as i64 + 3) {
            let mut ms = MIGRATIONS.to_vec();
            let sqls: Vec<&'static str> = (0..v - 1).map(|i| &*Box::leak(format!("CREATE TABLE t{} (id INTEGER) STRICT;", i + 1).into_boxed_str())).collect();
            let names: Vec<&'static str> = (0..v - 1).map(|i| &*Box::leak(format!("m{}", i + 1).into_boxed_str())).collect();
            for i in 0..(v - 1) as usize {
                ms.push(Migration { version: latest() + i as i64 + 1, name: names[i], sql: sqls[i] });
            }
            let stamp = 1_000 + v;
            let f = move || stamp;
            drop(open(d.path(), Some(&ms), None, Some(&f)));
        }
        let n = std::fs::read_dir(d.path().join("backups")).unwrap().filter(|e| e.as_ref().unwrap().file_name().to_string_lossy().ends_with(".bak")).count();
        assert_eq!(n, MAX_BACKUPS);
    }
}
