use crate::views::{set_views, FakeViews};
use orbyte_core::{MemorySecrets, MemorySettings, RecordingEmitter, Router, Services, Shell};
use serde_json::Value;
use std::path::PathBuf;
use std::sync::Arc;

struct Rec(Arc<RecordingEmitter>);

pub fn setup() -> (Arc<Services>, Router, Arc<FakeViews>) {
    let em = Arc::new(RecordingEmitter::default());
    let dir = std::env::temp_dir().join(format!("orbyte-web-test-{}", uuid::Uuid::new_v4().simple()));
    let _ = std::fs::create_dir_all(&dir);
    let s = Services::new(em.clone(), Arc::new(MemorySettings::default()), Arc::new(MemorySecrets::default()), dir.clone(), dir);
    s.singleton("test:rec", || Rec(em));
    let fake = FakeViews::new();
    set_views(&s, fake.clone());
    let mut r = Router::new();
    crate::register(&mut r);
    (s, r, fake)
}

pub fn recorded(s: &Services) -> Vec<(String, Value)> {
    s.singleton("test:rec", || Rec(Arc::new(RecordingEmitter::default()))).0.events.lock().clone()
}

pub async fn wait_for(cond: impl Fn() -> bool) {
    let t = std::time::Instant::now();
    while !cond() {
        assert!(t.elapsed() < std::time::Duration::from_secs(5), "timed out");
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
}

/// A shell whose confirmation dialogs always answer yes.
pub struct YesShell;
#[async_trait::async_trait]
impl Shell for YesShell {
    async fn pick_folder(&self) -> Option<PathBuf> {
        None
    }
    fn open_external(&self, _url: &str) -> Result<(), orbyte_core::AppError> {
        Ok(())
    }
    fn reveal(&self, _path: &std::path::Path) -> Result<(), orbyte_core::AppError> {
        Ok(())
    }
    fn window(&self, action: &str, _arg: Value) -> Result<Value, orbyte_core::AppError> {
        Ok(Value::Bool(action == "confirm"))
    }
}
