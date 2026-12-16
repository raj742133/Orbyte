//! The lock file Claude Code reads to find an IDE (port of `ide-bridge/lock-file.ts`):
//! `<CLAUDE_CONFIG_DIR or ~/.claude>/ide/<port>.lock` (JSON). Orbyte only touches lock files it wrote itself: it keeps
//! a ledger (port, pid, mtime, size) in userData; stale-lock cleanup deletes a file only when the ledger says Orbyte
//! wrote it, the writing process is gone, and the file's mtime and size still match.
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

pub const IDE_NAME: &str = "Orbyte";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LockData {
    pub workspace_folders: Vec<String>,
    pub pid: u32,
    pub ide_name: String,
    pub transport: String,
    pub running_in_windows: bool,
    pub auth_token: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LockStamp {
    pub port: u16,
    pub pid: u32,
    pub mtime_ms: f64,
    pub size: u64,
    /// FNV-1a of the bytes written. NTFS can report a different mtime right after the rename, so content
    /// identity (size + hash) is what proves the file is still ours; mtime is the fallback for old ledgers.
    #[serde(default)]
    pub hash: u64,
}

fn fnv(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf29ce484222325u64, |h, b| (h ^ *b as u64).wrapping_mul(0x100000001b3))
}

/// Where the CLI looks: CLAUDE_CONFIG_DIR when set, else ~/.claude; then /ide.
pub fn lock_dir_for(config_dir: Option<&str>, home: &Path) -> PathBuf {
    match config_dir.map(str::trim).filter(|s| !s.is_empty()) {
        Some(c) => PathBuf::from(c).join("ide"),
        None => home.join(".claude").join("ide"),
    }
}

pub fn default_lock_dir() -> PathBuf {
    let home = orbyte_core::process::home_dir().unwrap_or_default();
    lock_dir_for(std::env::var("CLAUDE_CONFIG_DIR").ok().as_deref(), &home)
}

pub fn lock_path(dir: &Path, port: u16) -> PathBuf {
    dir.join(format!("{port}.lock"))
}

fn stamp_of(file: &Path) -> std::io::Result<(f64, u64)> {
    let m = std::fs::metadata(file)?;
    let t = m.modified()?.duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs_f64() * 1000.0).unwrap_or(0.0);
    Ok((t, m.len()))
}

fn rand_hex(n: usize) -> String {
    let mut s = String::new();
    while s.len() < n * 2 {
        s.push_str(&uuid::Uuid::new_v4().simple().to_string());
    }
    s.truncate(n * 2);
    s
}

fn rename_retry(from: &Path, to: &Path) -> std::io::Result<()> {
    let mut last = None;
    for i in 0..10 {
        match std::fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last = Some(e);
                std::thread::sleep(std::time::Duration::from_millis(20 * (i + 1)));
            }
        }
    }
    Err(last.unwrap())
}

/// Atomic write: a temp file in the same folder (not *.lock, so the CLI never reads it half-written), then rename.
pub fn write_lock_file(dir: &Path, port: u16, data: &LockData) -> std::io::Result<LockStamp> {
    std::fs::create_dir_all(dir)?;
    let file = lock_path(dir, port);
    let tmp = dir.join(format!(".{port}.{}.tmp", rand_hex(6)));
    let bytes = serde_json::to_vec(data)?;
    std::fs::write(&tmp, &bytes)?;
    if let Err(e) = rename_retry(&tmp, &file) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    let (mtime_ms, size) = stamp_of(&file)?;
    Ok(LockStamp { port, pid: data.pid, mtime_ms, size, hash: fnv(&bytes) })
}

fn matches(file: &Path, s: &LockStamp) -> bool {
    let Ok((t, n)) = stamp_of(file) else { return false };
    if n != s.size {
        return false;
    }
    if s.hash != 0 {
        return std::fs::read(file).map(|b| fnv(&b) == s.hash).unwrap_or(false);
    }
    t == s.mtime_ms
}

/// Removes our lock file, but only if it is still the one we wrote.
pub fn remove_lock_file(dir: &Path, s: &LockStamp) -> bool {
    let file = lock_path(dir, s.port);
    if !matches(&file, s) {
        return false;
    }
    // Retried: a scanner briefly holding the file makes Windows refuse the delete.
    for i in 0..10 {
        match std::fs::remove_file(&file) {
            Ok(()) => return true,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return false,
            Err(_) => std::thread::sleep(std::time::Duration::from_millis(20 * (i + 1))),
        }
    }
    false
}

pub fn read_ledger(file: &Path) -> Vec<LockStamp> {
    std::fs::read_to_string(file).ok().and_then(|t| serde_json::from_str::<Vec<LockStamp>>(&t).ok()).filter(|v| v.len() <= 64 && v.iter().all(|e| e.port >= 1 && e.pid > 0)).unwrap_or_default()
}

pub fn write_ledger(file: &Path, entries: &[LockStamp]) -> std::io::Result<()> {
    if let Some(d) = file.parent() {
        std::fs::create_dir_all(d)?;
    }
    let keep = &entries[entries.len().saturating_sub(64)..];
    let tmp = PathBuf::from(format!("{}.{}.tmp", file.display(), rand_hex(4)));
    std::fs::write(&tmp, serde_json::to_vec(keep)?)?;
    rename_retry(&tmp, file)
}

/// PIDs that are alive right now (one `tasklist` / `ps` call).
pub async fn live_pids() -> HashSet<u32> {
    use orbyte_core::process::{run, RunOpts};
    let opts = RunOpts { timeout: std::time::Duration::from_secs(15), ..Default::default() };
    let mut set = HashSet::new();
    #[cfg(windows)]
    if let Ok(o) = run("tasklist", ["/FO", "CSV", "/NH"], &opts, None).await {
        for line in o.stdout.lines() {
            if let Some(pid) = line.split("\",\"").nth(1).and_then(|p| p.trim_matches('"').parse().ok()) {
                set.insert(pid);
            }
        }
    }
    #[cfg(not(windows))]
    if let Ok(o) = run("ps", ["-A", "-o", "pid="], &opts, None).await {
        set.extend(o.stdout.lines().filter_map(|l| l.trim().parse().ok()));
    }
    set
}

/// Startup cleanup: lock files from earlier Orbyte runs that did not exit cleanly.
pub fn sweep_stale_locks(dir: &Path, ledger_file: &Path, alive: &dyn Fn(u32) -> bool) -> usize {
    let entries = read_ledger(ledger_file);
    let mut keep = vec![];
    let mut removed = 0;
    for e in &entries {
        if e.pid == std::process::id() || alive(e.pid) {
            keep.push(*e);
            continue;
        }
        if remove_lock_file(dir, e) {
            removed += 1;
        }
    }
    if keep.len() != entries.len() {
        let _ = write_ledger(ledger_file, &keep);
    }
    removed
}

#[cfg(test)]
mod tests {
    use super::*;

    fn data(pid: u32, folders: &[&str]) -> LockData {
        LockData { workspace_folders: folders.iter().map(|s| s.to_string()).collect(), pid, ide_name: "Orbyte".into(), transport: "ws".into(), running_in_windows: true, auth_token: "a".repeat(64) }
    }

    #[test]
    fn lives_in_config_dir_or_home() {
        assert_eq!(lock_dir_for(Some("X:/cfg"), Path::new("H")), PathBuf::from("X:/cfg").join("ide"));
        assert_eq!(lock_dir_for(None, Path::new("C:/home")), Path::new("C:/home").join(".claude").join("ide"));
        assert_eq!(lock_dir_for(Some("  "), Path::new("H")), Path::new("H").join(".claude").join("ide"));
    }

    #[test]
    fn writes_atomically_with_the_cli_fields() {
        let t = tempfile::tempdir().unwrap();
        let dir = t.path().join("ide");
        let s = write_lock_file(&dir, 41234, &data(std::process::id(), &["C:\\w"])).unwrap();
        let names: Vec<_> = std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        assert_eq!(names, vec!["41234.lock"]);
        let v: serde_json::Value = serde_json::from_slice(&std::fs::read(lock_path(&dir, 41234)).unwrap()).unwrap();
        assert_eq!(v, serde_json::json!({ "workspaceFolders": ["C:\\w"], "pid": std::process::id(), "ideName": "Orbyte", "transport": "ws", "runningInWindows": true, "authToken": "a".repeat(64) }));
        assert_eq!((s.port, s.pid), (41234, std::process::id()));
        write_lock_file(&dir, 41234, &data(1, &["C:\\a", "C:\\b"])).unwrap();
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
    }

    #[test]
    fn removes_only_its_own_file() {
        let t = tempfile::tempdir().unwrap();
        let s = write_lock_file(t.path(), 5000, &data(1, &[])).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        std::fs::write(lock_path(t.path(), 5000), "{\"ideName\":\"Other\"}").unwrap();
        assert!(!remove_lock_file(t.path(), &s));
        assert!(lock_path(t.path(), 5000).exists());
        let s2 = write_lock_file(t.path(), 5001, &data(1, &[])).unwrap();
        assert!(remove_lock_file(t.path(), &s2));
        assert!(!lock_path(t.path(), 5001).exists());
    }

    #[test]
    fn sweep_deletes_only_dead_unchanged_ledger_entries() {
        let t = tempfile::tempdir().unwrap();
        let dir = t.path().join("ide");
        let ledger = t.path().join("l").join("ledger.json");
        let dead = write_lock_file(&dir, 6001, &data(999_991, &[])).unwrap();
        let alive = write_lock_file(&dir, 6002, &data(999_992, &[])).unwrap();
        let changed = write_lock_file(&dir, 6003, &data(999_993, &[])).unwrap();
        std::fs::write(lock_path(&dir, 6003), "{\"x\":1}").unwrap();
        std::fs::write(lock_path(&dir, 7000), "{\"ideName\":\"Visual Studio Code\"}").unwrap();
        write_ledger(&ledger, &[dead, alive, changed]).unwrap();
        assert_eq!(sweep_stale_locks(&dir, &ledger, &|p| p == 999_992), 1);
        assert!(!lock_path(&dir, 6001).exists());
        assert!(lock_path(&dir, 6002).exists());
        assert!(lock_path(&dir, 6003).exists());
        assert!(std::fs::read_to_string(lock_path(&dir, 7000)).unwrap().contains("Visual Studio Code"));
        assert_eq!(read_ledger(&ledger).iter().map(|e| e.port).collect::<Vec<_>>(), vec![6002]);
    }

    #[test]
    fn corrupt_ledger_is_empty() {
        let t = tempfile::tempdir().unwrap();
        let l = t.path().join("ledger.json");
        std::fs::write(&l, "{not json").unwrap();
        assert!(read_ledger(&l).is_empty());
        std::fs::write(&l, "[{\"port\":\"x\"}]").unwrap();
        assert!(read_ledger(&l).is_empty());
    }
}
