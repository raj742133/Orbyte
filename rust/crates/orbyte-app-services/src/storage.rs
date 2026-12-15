//! Settings > Storage (port of `storage.ts`): what Orbyte keeps on disk, and a Clean up for the parts that are safe
//! to delete. Only fixed folders inside the user-data folder are measured or removed; the renderer names an area id,
//! never a path. The database, backups, skills, voice models and mission worktrees are shown but never cleaned here.
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

/// Saved chat attachments older than this are removed by Clean up (same as `ATTACHMENT_TTL_MS`).
pub const ATTACHMENT_TTL: Duration = Duration::from_secs(3 * 24 * 60 * 60);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CleanableId {
    TestArtifacts,
    Updates,
    Attachments,
    BrowserCache,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct StorageArea {
    pub id: &'static str,
    pub label: &'static str,
    pub detail: &'static str,
    pub bytes: u64,
    pub cleanable: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct CleanResult {
    pub freed: u64,
    pub areas: Vec<StorageArea>,
}

/// The webview's HTTP cache: size and clear come from the app crate (Electron used its session API).
#[derive(Clone, Default)]
pub struct BrowserCache {
    pub size: Option<Arc<dyn Fn() -> u64 + Send + Sync>>,
    pub clear: Option<Arc<dyn Fn() + Send + Sync>>,
}

pub fn dir_size(p: &Path, depth: u32) -> u64 {
    let Ok(m) = std::fs::metadata(p) else { return 0 };
    if !m.is_dir() {
        return m.len();
    }
    if depth > 12 {
        return 0;
    }
    let Ok(rd) = std::fs::read_dir(p) else { return 0 };
    rd.filter_map(|e| e.ok()).map(|e| dir_size(&e.path(), depth + 1)).sum()
}

/// Removes everything inside `dir` (not the folder itself). Entries that cannot be removed (in use) are skipped.
fn empty_dir(dir: &Path) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.filter_map(|e| e.ok()) {
        let p = e.path();
        let is_dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
        let _ = if is_dir { std::fs::remove_dir_all(&p) } else { std::fs::remove_file(&p) };
    }
}

/// Removes saved attachments older than `ttl` (port of `purgeAttachments`). Returns how many were removed.
pub fn purge_attachments(root: &Path, ttl: Duration, now: SystemTime) -> usize {
    let Ok(rd) = std::fs::read_dir(root) else { return 0 };
    let mut removed = 0;
    for e in rd.filter_map(|e| e.ok()) {
        let p = e.path();
        let Ok(m) = std::fs::metadata(&p) else { continue };
        let old = m.modified().ok().and_then(|t| now.duration_since(t).ok()).map(|age| age > ttl).unwrap_or(false);
        if old {
            let r = if m.is_dir() { std::fs::remove_dir_all(&p) } else { std::fs::remove_file(&p) };
            if r.is_ok() {
                removed += 1;
            }
        }
    }
    removed
}

pub struct Storage {
    pub user_data: PathBuf,
    pub browser_cache: BrowserCache,
}

impl Storage {
    fn u(&self, n: &str) -> PathBuf {
        self.user_data.join(n)
    }

    pub fn usage(&self) -> Vec<StorageArea> {
        let tests = dir_size(&self.u("test-artifacts"), 0);
        let updates = dir_size(&self.u("updates"), 0);
        let attachments = dir_size(&self.u("attachments"), 0);
        let cache = self.browser_cache.size.as_ref().map(|f| f()).unwrap_or(0);
        let db: u64 = ["orbyte.sqlite", "orbyte.sqlite-wal", "orbyte.sqlite-shm"].iter().map(|f| dir_size(&self.u(f), 0)).sum();
        let backups = dir_size(&self.u("backups"), 0);
        let voice = dir_size(&self.u("voice-models"), 0);
        let missions = dir_size(&self.u("mission-worktrees"), 0);
        let skills = dir_size(&self.u("skills"), 0);
        let a = |id, label, detail, bytes, cleanable| StorageArea { id, label, detail, bytes, cleanable };
        vec![
            a("testArtifacts", "Test screenshots and traces", "Saved by the browser testing tools. Old ones are removed at startup anyway.", tests, true),
            a("updates", "Downloaded updates", "Installers downloaded by Check for updates.", updates, true),
            a("attachments", "Old chat attachments", "Files attached to chats more than 3 days ago.", attachments, true),
            a("browserCache", "Browser cache", "Cached web pages and images. They download again when needed.", cache, true),
            a("database", "Chats and settings", "Your chats, history and settings. Not cleaned here.", db, false),
            a("backups", "Backups", "Copies made before risky changes. Not cleaned here.", backups, false),
            a("voiceModels", "Voice models", "Remove them in Voice settings.", voice, false),
            a("missions", "Mission worktrees", "Work in progress of missions. Not cleaned here.", missions, false),
            a("skills", "Skills", "Installed skills. Not cleaned here.", skills, false),
        ]
    }

    pub fn clean(&self, ids: &[CleanableId]) -> CleanResult {
        let before = self.usage();
        let mut seen = std::collections::HashSet::new();
        for id in ids.iter().filter(|i| seen.insert(**i)) {
            match id {
                CleanableId::TestArtifacts => empty_dir(&self.u("test-artifacts")),
                CleanableId::Updates => empty_dir(&self.u("updates")),
                CleanableId::Attachments => {
                    purge_attachments(&self.u("attachments"), ATTACHMENT_TTL, SystemTime::now());
                }
                CleanableId::BrowserCache => {
                    if let Some(f) = &self.browser_cache.clear {
                        f();
                    }
                }
            }
        }
        let areas = self.usage();
        let sum = |a: &[StorageArea]| a.iter().filter(|x| x.cleanable).map(|x| x.bytes).sum::<u64>();
        CleanResult { freed: sum(&before).saturating_sub(sum(&areas)), areas }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};

    #[test]
    fn measures_and_cleans_only_cleanable() {
        let d = tempfile::tempdir().unwrap();
        let ud = d.path();
        for x in ["test-artifacts/p__t", "updates", "backups", "attachments"] {
            std::fs::create_dir_all(ud.join(x)).unwrap();
        }
        std::fs::write(ud.join("test-artifacts/p__t/a.png"), vec![0u8; 1000]).unwrap();
        std::fs::write(ud.join("updates/setup.exe"), vec![0u8; 500]).unwrap();
        std::fs::write(ud.join("backups/b.sqlite"), vec![0u8; 300]).unwrap();
        std::fs::write(ud.join("orbyte.sqlite"), vec![0u8; 200]).unwrap();
        std::fs::write(ud.join("attachments/fresh.png"), vec![0u8; 10]).unwrap();
        let cleared = Arc::new(AtomicU32::new(0));
        let c2 = cleared.clone();
        let s = Storage {
            user_data: ud.to_path_buf(),
            browser_cache: BrowserCache { size: Some(Arc::new(|| 50)), clear: Some(Arc::new(move || { c2.fetch_add(1, Ordering::SeqCst); })) },
        };
        let u = s.usage();
        let by = |id: &str| u.iter().find(|a| a.id == id).unwrap().clone();
        assert_eq!(by("testArtifacts").bytes, 1000);
        assert_eq!(by("updates").bytes, 500);
        assert_eq!((by("database").bytes, by("database").cleanable), (200, false));
        assert_eq!((by("backups").bytes, by("backups").cleanable), (300, false));
        let r = s.clean(&[CleanableId::TestArtifacts, CleanableId::Updates, CleanableId::BrowserCache, CleanableId::Attachments]);
        // The fake cache keeps reporting 50 and the fresh attachment stays: only the two folders were freed.
        assert_eq!(r.freed, 1500);
        assert!(ud.join("test-artifacts").exists());
        assert!(!ud.join("test-artifacts/p__t").exists());
        assert!(ud.join("backups/b.sqlite").exists());
        assert!(ud.join("orbyte.sqlite").exists());
        assert!(ud.join("attachments/fresh.png").exists());
        assert_eq!(cleared.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn purges_only_old_attachments() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join("a.png"), b"x").unwrap();
        let later = SystemTime::now() + ATTACHMENT_TTL + Duration::from_secs(60);
        assert_eq!(purge_attachments(d.path(), ATTACHMENT_TTL, SystemTime::now()), 0);
        assert_eq!(purge_attachments(d.path(), ATTACHMENT_TTL, later), 1);
        assert!(!d.path().join("a.png").exists());
    }
}
