//! Workspace change watcher (twin of `src/main/watcher.ts`). One recursive watch on the open root, debounced,
//! tells the renderer "something changed" (no paths, no content); the renderer re-lists and re-reads git status
//! through the normal validated IPC. node_modules and most of .git are ignored to bound the noise.
use notify::event::{AccessKind, EventKind};
use notify::{RecursiveMode, Watcher};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

pub const DEBOUNCE_MS: u64 = 250;

/// True when a change at this workspace-relative path could alter the file tree or git status.
pub fn is_relevant(filename: Option<&str>) -> bool {
    let Some(filename) = filename else { return true }; // the platform did not say what changed: assume something did
    let parts: Vec<&str> = filename.split(['\\', '/']).collect();
    if parts.contains(&"node_modules") {
        return false;
    }
    if parts[0] == ".git" {
        // Only the files that move status: the index, HEAD and refs. Objects, logs and lock files are noise.
        let name = parts.get(1).copied().unwrap_or("");
        return name == "index" || name == "HEAD" || name == "refs";
    }
    true
}

pub struct WorkspaceWatcher {
    root: PathBuf,
    closed: Arc<AtomicBool>,
    _w: Option<notify::RecommendedWatcher>,
}

impl WorkspaceWatcher {
    pub fn root(&self) -> &Path {
        &self.root
    }
}

impl Drop for WorkspaceWatcher {
    fn drop(&mut self) {
        self.closed.store(true, Ordering::SeqCst);
    }
}

fn rel_of(root: &Path, p: &Path) -> Option<String> {
    p.strip_prefix(root).ok().map(|r| r.to_string_lossy().replace('\\', "/"))
}

/// Watches `root` recursively; `on_change` runs at most once per debounce window, on a background thread.
pub fn watch_workspace(root: &Path, on_change: Arc<dyn Fn() + Send + Sync>) -> WorkspaceWatcher {
    let closed = Arc::new(AtomicBool::new(false));
    let pending = Arc::new(AtomicBool::new(false));
    let (c2, r2) = (closed.clone(), root.to_path_buf());
    let fire = move || {
        if pending.swap(true, Ordering::SeqCst) {
            return;
        }
        let (pending, closed, on_change) = (pending.clone(), c2.clone(), on_change.clone());
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(DEBOUNCE_MS));
            pending.store(false, Ordering::SeqCst);
            if !closed.load(Ordering::SeqCst) {
                on_change();
            }
        });
    };
    let handler = move |res: notify::Result<notify::Event>| {
        // A deleted root or a platform limit must not crash the app: errors are ignored.
        let Ok(ev) = res else { return };
        if matches!(ev.kind, EventKind::Access(AccessKind::Read | AccessKind::Open(_) | AccessKind::Any)) {
            return; // reads do not change the tree
        }
        let relevant = ev.paths.is_empty() || ev.paths.iter().any(|p| is_relevant(rel_of(&r2, p).as_deref().filter(|s| !s.is_empty())));
        if relevant {
            fire();
        }
    };
    // Recursive watching unsupported here: the Explorer simply stays manual.
    let w = notify::recommended_watcher(handler).ok().and_then(|mut w| w.watch(root, RecursiveMode::Recursive).ok().map(|_| w));
    WorkspaceWatcher { root: root.to_path_buf(), closed, _w: w }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_ordinary_files_and_unknown_changes() {
        assert!(is_relevant(Some("src/a.ts")));
        assert!(is_relevant(None));
    }
    #[test]
    fn ignores_node_modules_at_any_depth() {
        assert!(!is_relevant(Some("node_modules/x/index.js")));
        assert!(!is_relevant(Some("pkg\\node_modules\\x")));
    }
    #[test]
    fn only_status_moving_git_files() {
        assert!(is_relevant(Some(".git/index")));
        assert!(is_relevant(Some(".git/HEAD")));
        assert!(is_relevant(Some(".git/refs/heads/main")));
        assert!(!is_relevant(Some(".git/objects/ab/cdef")));
        assert!(!is_relevant(Some(".git/index.lock")));
    }

    #[test]
    fn debounced_change_fires_once_and_close_stops_it() {
        let dir = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(dir.path()).unwrap();
        let n = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let n2 = n.clone();
        let w = watch_workspace(&root, Arc::new(move || {
            n2.fetch_add(1, Ordering::SeqCst);
        }));
        std::thread::sleep(Duration::from_millis(100));
        for i in 0..5 {
            std::fs::write(root.join(format!("f{i}.txt")), "x").unwrap();
        }
        std::thread::sleep(Duration::from_millis(800));
        assert_eq!(n.load(Ordering::SeqCst), 1);
        std::fs::create_dir(root.join("node_modules")).unwrap();
        std::thread::sleep(Duration::from_millis(600));
        let before = n.load(Ordering::SeqCst);
        std::fs::write(root.join("node_modules").join("x.js"), "x").unwrap();
        std::thread::sleep(Duration::from_millis(600));
        assert_eq!(n.load(Ordering::SeqCst), before, "node_modules changes are ignored");
        drop(w);
        std::fs::write(root.join("after.txt"), "x").unwrap();
        std::thread::sleep(Duration::from_millis(600));
        assert_eq!(n.load(Ordering::SeqCst), before);
    }
}
