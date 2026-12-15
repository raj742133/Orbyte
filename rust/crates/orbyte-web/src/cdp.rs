//! A headless Chrome in a throw-away, signed-out profile, driven over its loopback DevTools WebSocket (shared by
//! `external_browser` and `live_chrome`). Page content is untrusted and never leaves this module except as the values
//! the callers explicitly extract.
use crate::sys;
use futures::{SinkExt, StreamExt};
use orbyte_core::{AppError, AppResult, ErrorCode};
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message;

pub const CALL_TIMEOUT: Duration = Duration::from_secs(20);

pub type EventFn = Arc<dyn Fn(String, Value, Option<String>) + Send + Sync>;

/// One CDP connection: request/response by id, events to a callback (method, params, sessionId).
pub struct Cdp {
    out: mpsc::UnboundedSender<Message>,
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>>,
    seq: AtomicU64,
    closed: tokio_util_like::Flag,
}

/// Minimal closed flag with a waiter (no extra dependency).
mod tokio_util_like {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    #[derive(Clone, Default)]
    pub struct Flag(Arc<(AtomicBool, tokio::sync::Notify)>);
    impl Flag {
        pub fn set(&self) {
            self.0 .0.store(true, Ordering::SeqCst);
            self.0 .1.notify_waiters();
        }
        pub fn is_set(&self) -> bool {
            self.0 .0.load(Ordering::SeqCst)
        }
        pub async fn wait(&self) {
            while !self.is_set() {
                let n = self.0 .1.notified();
                if self.is_set() {
                    return;
                }
                n.await;
            }
        }
    }
}

impl Cdp {
    pub async fn connect(url: &str, on_event: EventFn) -> AppResult<Arc<Cdp>> {
        let (ws, _) = tokio_tungstenite::connect_async(url).await.map_err(|_| AppError::new(ErrorCode::ProviderFailed, "Could not reach headless Chrome"))?;
        let (mut sink, mut stream) = ws.split();
        let (tx, mut rx) = mpsc::unbounded_channel::<Message>();
        let pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>> = Arc::default();
        let closed = tokio_util_like::Flag::default();
        tokio::spawn(async move {
            while let Some(m) = rx.recv().await {
                if sink.send(m).await.is_err() {
                    break;
                }
            }
            let _ = sink.close().await;
        });
        let p2 = pending.clone();
        let c2 = closed.clone();
        tokio::spawn(async move {
            while let Some(Ok(msg)) = stream.next().await {
                let text = match msg {
                    Message::Text(t) => t.to_string(),
                    Message::Close(_) => break,
                    _ => continue,
                };
                let Ok(m) = serde_json::from_str::<Value>(&text) else { continue };
                if let Some(id) = m.get("id").and_then(Value::as_u64) {
                    if let Some(tx) = p2.lock().remove(&id) {
                        let _ = tx.send(m);
                    }
                    continue;
                }
                if let Some(method) = m.get("method").and_then(Value::as_str) {
                    on_event(method.to_string(), m.get("params").cloned().unwrap_or(Value::Null), m.get("sessionId").and_then(Value::as_str).map(str::to_string));
                }
            }
            c2.set();
            for (_, tx) in p2.lock().drain() {
                let _ = tx.send(json!({ "error": { "message": "Chrome closed" } }));
            }
        });
        Ok(Arc::new(Cdp { out: tx, pending, seq: AtomicU64::new(0), closed }))
    }

    pub fn is_closed(&self) -> bool {
        self.closed.is_set()
    }
    pub async fn wait_closed(&self) {
        self.closed.wait().await
    }

    pub async fn send(&self, method: &str, params: Value, session: Option<&str>) -> AppResult<Value> {
        if self.is_closed() {
            return Err(AppError::not_found("Chrome is not running"));
        }
        let id = self.seq.fetch_add(1, Ordering::SeqCst) + 1;
        let (tx, rx) = oneshot::channel();
        self.pending.lock().insert(id, tx);
        let mut msg = json!({ "id": id, "method": method, "params": params });
        if let Some(s) = session {
            msg["sessionId"] = json!(s);
        }
        if self.out.send(Message::Text(msg.to_string().into())).is_err() {
            self.pending.lock().remove(&id);
            return Err(AppError::not_found("Chrome is not running"));
        }
        match tokio::time::timeout(CALL_TIMEOUT, rx).await {
            Ok(Ok(m)) => match m.get("error") {
                Some(e) => Err(AppError::new(ErrorCode::ProviderFailed, e["message"].as_str().unwrap_or("CDP error").chars().take(200).collect::<String>())),
                None => Ok(m.get("result").cloned().unwrap_or(Value::Null)),
            },
            Ok(Err(_)) => Err(AppError::new(ErrorCode::ProviderFailed, "Chrome closed")),
            Err(_) => {
                self.pending.lock().remove(&id);
                Err(AppError::new(ErrorCode::ProviderFailed, format!("{method} timed out")))
            }
        }
    }

    pub fn close(&self) {
        let _ = self.out.send(Message::Close(None));
    }
}

/// A running headless Chrome and its temporary profile folder.
pub struct Chrome {
    pub ws_url: String,
    pid: Option<u32>,
    child: Option<tokio::process::Child>,
    profile: PathBuf,
}

impl Chrome {
    /// Starts Chrome (or Edge) headless with a fresh profile and waits for its DevTools endpoint.
    pub async fn launch(exe: Option<&Path>, prefix: &str) -> AppResult<Chrome> {
        let exe = match exe {
            Some(p) => p.to_path_buf(),
            None => sys::find_chrome().ok_or_else(|| AppError::not_found("Chrome or Edge was not found"))?,
        };
        if !exe.exists() {
            return Err(AppError::not_found("Chrome or Edge was not found"));
        }
        let profile = std::env::temp_dir().join(format!("{prefix}{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&profile).map_err(AppError::internal)?;
        let args = vec![
            "--headless=new".to_string(),
            format!("--user-data-dir={}", profile.display()),
            "--remote-debugging-port=0".into(),
            "--no-first-run".into(),
            "--no-default-browser-check".into(),
            "--disable-extensions".into(),
            "--disable-sync".into(),
            "--disable-background-networking".into(),
            "--disable-component-update".into(),
            "--mute-audio".into(),
            "about:blank".into(),
        ];
        let mut cmd = orbyte_core::process::command(&exe.to_string_lossy(), &args);
        cmd.env_clear().envs(sys::allow_list_env()).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).kill_on_drop(true);
        let child = cmd.spawn().map_err(|_| AppError::new(ErrorCode::ProviderFailed, "Headless Chrome did not start"))?;
        let mut me = Chrome { ws_url: String::new(), pid: child.id(), child: Some(child), profile };
        let port_file = me.profile.join("DevToolsActivePort");
        for _ in 0..100 {
            if let Ok(t) = std::fs::read_to_string(&port_file) {
                let mut l = t.lines();
                if let (Some(port), Some(path)) = (l.next(), l.next()) {
                    if !port.trim().is_empty() && !path.trim().is_empty() {
                        me.ws_url = format!("ws://127.0.0.1:{}{}", port.trim(), path.trim());
                        return Ok(me);
                    }
                }
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        me.shutdown().await;
        Err(AppError::new(ErrorCode::ProviderFailed, "Headless Chrome did not start"))
    }

    pub fn pid(&self) -> Option<u32> {
        self.pid
    }

    /// Kills Chrome, waits for it to exit (up to 3 s), then removes the profile (Windows keeps files locked until exit).
    pub async fn shutdown(&mut self) {
        if let Some(mut c) = self.child.take() {
            let _ = c.start_kill();
            if let Some(pid) = self.pid {
                orbyte_core::process::kill_tree(pid).await;
            }
            let _ = tokio::time::timeout(Duration::from_secs(3), c.wait()).await;
        }
        let dir = self.profile.clone();
        for _ in 0..10 {
            if !dir.exists() || std::fs::remove_dir_all(&dir).is_ok() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }
}
