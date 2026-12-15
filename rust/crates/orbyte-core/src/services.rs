//! Shared services every area crate can reach through `Ctx::services`.
//! Persistent implementations (SQLite settings, DPAPI secrets) live in `orbyte-app-services`; the in-memory
//! ones here are for tests and for safe mode.
use parking_lot::RwLock;
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

/// Main → renderer events (`terminal:data`, `workspace:changed`, ...). Only names in the TS `EVENTS` list
/// are delivered; the app crate enforces that.
pub trait Emitter: Send + Sync {
    fn emit(&self, event: &str, payload: Value);
}

/// Settings as the renderer sees them (`settings:get` shape): a JSON object, defaults filled in.
pub trait SettingsStore: Send + Sync {
    fn get(&self) -> Value;
    /// Applies a validated patch (top-level keys) and returns the new settings.
    fn update(&self, patch: Map<String, Value>) -> Result<Value, crate::AppError>;
}

/// Named secrets (GitHub token, Notion token, ...), encrypted at rest by the persistent implementation.
pub trait SecretStore: Send + Sync {
    fn get(&self, name: &str) -> Result<Option<String>, crate::AppError>;
    fn set(&self, name: &str, value: &str) -> Result<(), crate::AppError>;
    fn delete(&self, name: &str) -> Result<(), crate::AppError>;
    fn available(&self) -> bool {
        true
    }
}

/// Desktop actions the app crate provides through Tauri (no-ops in tests).
#[async_trait::async_trait]
pub trait Shell: Send + Sync {
    /// The native folder picker; `None` when cancelled.
    async fn pick_folder(&self) -> Option<PathBuf>;
    /// Opens an http(s) URL in the user's default browser.
    fn open_external(&self, url: &str) -> Result<(), crate::AppError>;
    /// Shows a file or folder in the OS file manager.
    fn reveal(&self, path: &std::path::Path) -> Result<(), crate::AppError>;
    /// Window-level actions (`"translucent"`, `"attention"`, `"close"`...), argument and result as JSON.
    fn window(&self, action: &str, arg: Value) -> Result<Value, crate::AppError>;
}

/// A one-shot model call used outside the chat: commit drafts, inline completion, context drafts, missions.
#[derive(Debug, Clone, Default)]
pub struct ModelRequest {
    /// `"claude-code"`, `"antigravity"`, or a provider id; `None` = the user's default.
    pub provider: Option<String>,
    pub prompt: String,
    pub cwd: Option<PathBuf>,
    /// No tools, no session persistence (isolated one-shot).
    pub isolated: bool,
    pub model: Option<String>,
}

#[async_trait::async_trait]
pub trait ModelRunner: Send + Sync {
    async fn complete(&self, req: ModelRequest, cancel: tokio_util::sync::CancellationToken) -> Result<String, crate::AppError>;
}

pub struct NoShell;
#[async_trait::async_trait]
impl Shell for NoShell {
    async fn pick_folder(&self) -> Option<PathBuf> {
        None
    }
    fn open_external(&self, _url: &str) -> Result<(), crate::AppError> {
        Ok(())
    }
    fn reveal(&self, _path: &std::path::Path) -> Result<(), crate::AppError> {
        Ok(())
    }
    fn window(&self, _action: &str, _arg: Value) -> Result<Value, crate::AppError> {
        Ok(Value::Null)
    }
}

pub struct NoModels;
#[async_trait::async_trait]
impl ModelRunner for NoModels {
    async fn complete(&self, _req: ModelRequest, _cancel: tokio_util::sync::CancellationToken) -> Result<String, crate::AppError> {
        Err(crate::AppError::new(crate::ErrorCode::ProviderNotFound, "No model provider is set up."))
    }
}

pub struct Services {
    pub emitter: Arc<dyn Emitter>,
    shell: RwLock<Arc<dyn Shell>>,
    models: RwLock<Arc<dyn ModelRunner>>,
    pub settings: Arc<dyn SettingsStore>,
    pub secrets: Arc<dyn SecretStore>,
    /// Orbyte's user-data folder (`ORBYTE_USER_DATA_DIR` in tests).
    pub user_data: PathBuf,
    /// Root of the Electron app's resources (bundled MCP servers, voice models...), if any.
    pub resources: PathBuf,
    roots: RwLock<HashMap<String, PathBuf>>,
    safe_mode: AtomicBool,
    /// Free-form per-area singletons (`type_map`-style), so crates can share state without depending on each other.
    extensions: RwLock<HashMap<&'static str, Arc<dyn std::any::Any + Send + Sync>>>,
}

impl Services {
    pub fn new(emitter: Arc<dyn Emitter>, settings: Arc<dyn SettingsStore>, secrets: Arc<dyn SecretStore>, user_data: PathBuf, resources: PathBuf) -> Arc<Self> {
        Arc::new(Self {
            emitter,
            shell: RwLock::new(Arc::new(NoShell)),
            models: RwLock::new(Arc::new(NoModels)),
            settings,
            secrets,
            user_data,
            resources,
            roots: RwLock::new(HashMap::new()),
            safe_mode: AtomicBool::new(false),
            extensions: RwLock::new(HashMap::new()),
        })
    }

    /// In-memory services with a recording emitter and a temporary user-data folder.
    pub fn for_tests() -> Arc<Self> {
        let dir = std::env::temp_dir().join(format!("orbyte-test-{}-{}", std::process::id(), next_id()));
        let _ = std::fs::create_dir_all(&dir);
        Self::new(Arc::new(RecordingEmitter::default()), Arc::new(MemorySettings::default()), Arc::new(MemorySecrets::default()), dir.clone(), dir)
    }

    pub fn shell(&self) -> Arc<dyn Shell> {
        self.shell.read().clone()
    }
    pub fn set_shell(&self, shell: Arc<dyn Shell>) {
        *self.shell.write() = shell;
    }
    pub fn models(&self) -> Arc<dyn ModelRunner> {
        self.models.read().clone()
    }
    pub fn set_models(&self, models: Arc<dyn ModelRunner>) {
        *self.models.write() = models;
    }

    pub fn emit(&self, event: &str, payload: Value) {
        self.emitter.emit(event, payload);
    }

    /// The open folder of a project.
    pub fn root(&self, project_id: &str) -> Option<PathBuf> {
        self.roots.read().get(project_id).cloned()
    }
    pub fn set_root(&self, project_id: &str, root: Option<PathBuf>) {
        let mut m = self.roots.write();
        match root {
            Some(r) => {
                m.insert(project_id.to_string(), r);
            }
            None => {
                m.remove(project_id);
            }
        }
    }
    pub fn roots(&self) -> HashMap<String, PathBuf> {
        self.roots.read().clone()
    }

    pub fn safe_mode(&self) -> bool {
        self.safe_mode.load(Ordering::Relaxed)
    }
    pub fn set_safe_mode(&self, on: bool) {
        self.safe_mode.store(on, Ordering::Relaxed);
    }

    /// Gets or creates a shared singleton stored under `key`.
    pub fn singleton<T: Send + Sync + 'static>(&self, key: &'static str, make: impl FnOnce() -> T) -> Arc<T> {
        if let Some(v) = self.extensions.read().get(key) {
            if let Ok(t) = v.clone().downcast::<T>() {
                return t;
            }
        }
        let mut w = self.extensions.write();
        let v = w.entry(key).or_insert_with(|| Arc::new(make()) as Arc<dyn std::any::Any + Send + Sync>).clone();
        v.downcast::<T>().expect("singleton key reused with another type")
    }

    /// A settings value by top-level key (e.g. `"extensions"`, `"editor"`), or `Null`.
    pub fn setting(&self, key: &str) -> Value {
        self.settings.get().get(key).cloned().unwrap_or(Value::Null)
    }
}

fn next_id() -> u64 {
    use std::sync::atomic::AtomicU64;
    static N: AtomicU64 = AtomicU64::new(0);
    N.fetch_add(1, Ordering::Relaxed)
}

/// Records events (tests).
#[derive(Default)]
pub struct RecordingEmitter {
    pub events: parking_lot::Mutex<Vec<(String, Value)>>,
}
impl Emitter for RecordingEmitter {
    fn emit(&self, event: &str, payload: Value) {
        self.events.lock().push((event.to_string(), payload));
    }
}

#[derive(Default)]
pub struct MemorySettings {
    pub value: RwLock<Map<String, Value>>,
}
impl SettingsStore for MemorySettings {
    fn get(&self) -> Value {
        Value::Object(self.value.read().clone())
    }
    fn update(&self, patch: Map<String, Value>) -> Result<Value, crate::AppError> {
        let mut v = self.value.write();
        for (k, x) in patch {
            v.insert(k, x);
        }
        Ok(Value::Object(v.clone()))
    }
}

#[derive(Default)]
pub struct MemorySecrets {
    pub values: RwLock<HashMap<String, String>>,
}
impl SecretStore for MemorySecrets {
    fn get(&self, name: &str) -> Result<Option<String>, crate::AppError> {
        Ok(self.values.read().get(name).cloned())
    }
    fn set(&self, name: &str, value: &str) -> Result<(), crate::AppError> {
        crate::redact::REDACTOR.register(value);
        self.values.write().insert(name.to_string(), value.to_string());
        Ok(())
    }
    fn delete(&self, name: &str) -> Result<(), crate::AppError> {
        self.values.write().remove(name);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn roots_and_singletons() {
        let s = Services::for_tests();
        assert!(s.root("p").is_none());
        s.set_root("p", Some(PathBuf::from("C:/x")));
        assert_eq!(s.root("p").unwrap(), PathBuf::from("C:/x"));
        let a = s.singleton("counter", || parking_lot::Mutex::new(1u32));
        *a.lock() += 1;
        let b = s.singleton("counter", || parking_lot::Mutex::new(100u32));
        assert_eq!(*b.lock(), 2);
    }
}
