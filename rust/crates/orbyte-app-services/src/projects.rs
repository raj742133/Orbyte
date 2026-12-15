//! Open projects (port of `project-registry.ts` + the `projects:*` handlers in index.ts). A project is an id; its
//! folder is `Services::root(id)` (set by the workspace crate) and its processes belong to the crates that run them,
//! which the app crate connects through `ProjectHooks` (counts for the tab strip, shutdown on close).
use futures::future::BoxFuture;
use orbyte_core::{AppError, ErrorCode, Services, DEFAULT_PROJECT_ID};
use parking_lot::{Mutex, RwLock};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

pub const OPEN_PROJECTS_FILE: &str = "open-projects.json";

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ProjectCounts {
    /// Agent runs in progress or waiting for a free slot.
    pub agents: u32,
    pub terminals: u32,
    pub preview_active: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSummary {
    pub id: String,
    pub name: Option<String>,
    pub agents: u32,
    pub terminals: u32,
    pub preview_active: bool,
}

#[derive(Clone, Default)]
pub struct ProjectHooks {
    pub counts: Option<Arc<dyn Fn(&str) -> ProjectCounts + Send + Sync>>,
    /// Stops a project's agents, terminals, preview and missions (`ProjectContext.shutdown`).
    pub shutdown: Option<Arc<dyn Fn(String) -> BoxFuture<'static, ()> + Send + Sync>>,
}

pub struct ProjectRegistry {
    ids: Mutex<Vec<String>>,
    next: AtomicU64,
    hooks: RwLock<ProjectHooks>,
    saved_roots: Mutex<Option<String>>,
}

impl Default for ProjectRegistry {
    fn default() -> Self {
        Self { ids: Mutex::new(vec![DEFAULT_PROJECT_ID.to_string()]), next: AtomicU64::new(1), hooks: RwLock::new(ProjectHooks::default()), saved_roots: Mutex::new(None) }
    }
}

impl ProjectRegistry {
    /// An empty registry (tests); the app's registry always starts with the default project.
    pub fn empty() -> Self {
        let r = Self::default();
        r.ids.lock().clear();
        r
    }

    pub fn set_hooks(&self, hooks: ProjectHooks) {
        *self.hooks.write() = hooks;
    }

    pub fn add(&self, id: &str) -> Result<(), AppError> {
        let mut ids = self.ids.lock();
        if ids.iter().any(|x| x == id) {
            return Err(AppError::validation("A project with this id is already open"));
        }
        ids.push(id.to_string());
        Ok(())
    }

    /// Resolves a project; `None` means the default project. Unknown ids are NOT_FOUND.
    pub fn get(&self, id: Option<&str>) -> Result<String, AppError> {
        let id = id.unwrap_or(DEFAULT_PROJECT_ID);
        if self.ids.lock().iter().any(|x| x == id) {
            Ok(id.to_string())
        } else {
            Err(AppError::new(ErrorCode::NotFound, "Unknown project"))
        }
    }

    pub fn list(&self) -> Vec<String> {
        self.ids.lock().clone()
    }

    /// A new project id (`p1`, `p2`, ...), registered.
    pub fn open_new(&self) -> String {
        loop {
            let id = format!("p{}", self.next.fetch_add(1, Ordering::SeqCst));
            if self.add(&id).is_ok() {
                return id;
            }
        }
    }

    /// Runs the shutdown hook of one project (its processes stop; it stays registered).
    pub async fn shutdown_project(&self, id: &str) {
        let h = self.hooks.read().shutdown.clone();
        if let Some(h) = h {
            h(id.to_string()).await;
        }
    }

    /// Shuts the project down and forgets it. False when it was not open.
    pub async fn remove(&self, id: &str) -> bool {
        if !self.ids.lock().iter().any(|x| x == id) {
            return false;
        }
        self.shutdown_project(id).await;
        let mut ids = self.ids.lock();
        let before = ids.len();
        ids.retain(|x| x != id);
        ids.len() != before
    }

    pub fn counts(&self, id: &str) -> ProjectCounts {
        self.hooks.read().counts.as_ref().map(|f| f(id)).unwrap_or_default()
    }

    /// True while any project still has a process to stop.
    pub fn busy(&self) -> bool {
        self.list().iter().any(|id| {
            let c = self.counts(id);
            c.agents > 0 || c.terminals > 0 || c.preview_active
        })
    }

    pub async fn shutdown(&self) {
        for id in self.list() {
            self.shutdown_project(&id).await;
        }
    }

    pub fn summary(&self, services: &Services, id: &str) -> ProjectSummary {
        let c = self.counts(id);
        let name = services.root(id).and_then(|r| r.file_name().map(|n| n.to_string_lossy().into_owned()));
        ProjectSummary { id: id.to_string(), name, agents: c.agents, terminals: c.terminals, preview_active: c.preview_active }
    }

    /// Restart restores the open folders: their roots go to `open-projects.json` when the list changes.
    pub fn save_open_projects(&self, services: &Services) {
        let roots: Vec<String> = self.list().iter().filter_map(|id| services.root(id)).map(|p| p.to_string_lossy().into_owned()).collect();
        let text = serde_json::to_string(&roots).unwrap_or_else(|_| "[]".into());
        let mut saved = self.saved_roots.lock();
        if saved.as_deref() == Some(text.as_str()) {
            return;
        }
        *saved = Some(text.clone());
        let _ = std::fs::write(services.user_data.join(OPEN_PROJECTS_FILE), text);
    }

    /// Marks the current roots as already saved (after the app crate restored them).
    pub fn mark_saved(&self, services: &Services) {
        let roots: Vec<String> = self.list().iter().filter_map(|id| services.root(id)).map(|p| p.to_string_lossy().into_owned()).collect();
        *self.saved_roots.lock() = serde_json::to_string(&roots).ok();
    }
}

/// The folders open at the last exit, for the app crate to reopen (the first in the default project, the rest via
/// `open_new`). Folders that no longer exist are skipped.
pub fn saved_project_roots(user_data: &Path) -> Vec<PathBuf> {
    let Ok(text) = std::fs::read_to_string(user_data.join(OPEN_PROJECTS_FILE)) else { return vec![] };
    let Ok(serde_json::Value::Array(items)) = serde_json::from_str(&text) else { return vec![] };
    items.iter().filter_map(|v| v.as_str()).map(PathBuf::from).filter(|p| p.is_dir()).collect()
}

/// This app's registry.
pub fn registry(services: &Services) -> Arc<ProjectRegistry> {
    services.singleton("app-services:projects", ProjectRegistry::default)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn defaults_and_rejects_unknown_or_duplicate() {
        let r = ProjectRegistry::empty();
        r.add("default").unwrap();
        assert_eq!(r.get(None).unwrap(), "default");
        assert_eq!(r.get(Some("nope")).unwrap_err().message, "Unknown project");
        assert!(r.add("default").unwrap_err().message.contains("already open"));
    }

    #[tokio::test]
    async fn shuts_down_only_removed_and_busy() {
        let r = ProjectRegistry::empty();
        r.add("default").unwrap();
        r.add("b").unwrap();
        let calls = Arc::new(Mutex::new(Vec::<String>::new()));
        let c2 = calls.clone();
        r.set_hooks(ProjectHooks {
            counts: Some(Arc::new(|id| ProjectCounts { agents: (id == "b") as u32, ..Default::default() })),
            shutdown: Some(Arc::new(move |id| {
                let c = c2.clone();
                Box::pin(async move { c.lock().push(id) })
            })),
        });
        assert!(r.busy());
        assert!(r.remove("b").await);
        assert_eq!(*calls.lock(), vec!["b".to_string()]);
        assert!(!r.remove("b").await);
        assert!(!r.busy());
    }
}
