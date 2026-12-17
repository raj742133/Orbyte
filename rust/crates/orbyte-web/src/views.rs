//! Embedded web views: the portable stand-in for Electron's `WebContentsView` / `BrowserWindow`.
//!
//! The app crate implements [`EmbeddedViews`] with Tauri child webviews (WebView2 on Windows); this crate keeps every
//! policy, URL and state decision and only asks the implementation for primitive operations. Everything a page sends
//! back (titles, URLs, CDP results) is untrusted. Tests use [`FakeViews`].
use orbyte_core::{AppError, AppResult, Services};
use parking_lot::{Mutex, RwLock};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Arc;

pub type ViewId = u64;

/// Where a view lives: laid over the main window (Browser tab) or inside its own top-level window (Live Preview).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Host {
    Main,
    Window(String),
}

/// Storage a view uses. Named and default profiles persist under the user-data folder; `Ephemeral` keeps nothing.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum Profile {
    /// The Browser tab's default profile (`persist:orbyte-browser`).
    Browser,
    /// A named Browser-tab profile (`persist:orbyte-browser-<name>`).
    Named(String),
    /// In memory only (private tabs, the preview): its key keeps views that share it together.
    Ephemeral(String),
}

impl Profile {
    /// Folder name under `<userData>/webviews` for persistent profiles; None for ephemeral ones.
    pub fn dir_name(&self) -> Option<String> {
        match self {
            Profile::Browser => Some("orbyte-browser".into()),
            Profile::Named(n) => Some(format!("orbyte-browser-{n}")),
            Profile::Ephemeral(_) => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// What a view reports. Called from the UI thread: implementations of the sink must not block or call back into
/// [`EmbeddedViews`] synchronously (they spawn a task instead).
#[derive(Debug, Clone, PartialEq)]
pub enum ViewEvent {
    LoadStarted { url: String },
    LoadFinished { url: String },
    TitleChanged { title: String },
    /// The page asked for a new window (link with target, window.open). The view did not open it.
    NewWindow { url: String },
    /// A navigation or request was refused by the guard or the request filter.
    Blocked { url: String },
    DownloadBlocked { name: String },
    /// A subscribed CDP event (`Runtime.consoleAPICalled`, `Network.responseReceived`, ...).
    Cdp { method: String, params: Value },
    Crashed { reason: String },
    /// A key the view's `keys` filter claimed while the page had focus; the page did not get it.
    Key { input: crate::browser_policy::KeyInput },
}

pub type EventSink = Arc<dyn Fn(ViewId, ViewEvent) + Send + Sync>;
pub type UrlFilter = Arc<dyn Fn(&str) -> bool + Send + Sync>;
/// Keys pressed in the page that the app handles (like Electron's `before-input-event`): true = take it from the page.
pub type KeyFilter = Arc<dyn Fn(&crate::browser_policy::KeyInput) -> bool + Send + Sync>;

#[derive(Clone)]
pub struct ViewSpec {
    pub host: Host,
    pub url: String,
    pub profile: Profile,
    pub user_agent: Option<String>,
    /// Main-frame navigations the view may make (false = cancelled, then `Blocked` is reported).
    pub navigation_guard: UrlFilter,
    /// Every request (sub-resources too); None = no filter. false = the request fails.
    pub request_filter: Option<UrlFilter>,
    /// CDP events to forward as `ViewEvent::Cdp`, e.g. `["Runtime.consoleAPICalled"]`. The domains are enabled first.
    pub cdp_events: Vec<String>,
    /// App shortcuts while the page has focus; None = the page gets every key.
    pub keys: Option<KeyFilter>,
    /// Put the view in a browser environment with a local DevTools port (127.0.0.1 only), so its DevTools can be
    /// docked in another view (`devtools_frontend`). Any local program can reach that port while the view lives.
    pub debuggable: bool,
    pub events: EventSink,
}

#[derive(Debug, Clone)]
pub struct WindowSpec {
    pub label: String,
    pub title: String,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum WindowAction {
    /// Content size in logical pixels.
    SetSize(f64, f64),
    /// None toggles.
    Fullscreen(Option<bool>),
    Close,
    Info,
}

#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct WindowInfo {
    pub width: f64,
    pub height: f64,
    pub fullscreen: bool,
}

#[async_trait::async_trait]
pub trait EmbeddedViews: Send + Sync {
    /// A top-level window that hosts views (`Host::Window(label)`). `on_resize` / `on_closed` fire on user actions.
    fn create_window(&self, spec: WindowSpec, on_resize: Arc<dyn Fn(WindowInfo) + Send + Sync>, on_closed: Arc<dyn Fn() + Send + Sync>) -> AppResult<()>;
    fn window(&self, label: &str, action: WindowAction) -> AppResult<WindowInfo>;
    /// Creates a hidden view and starts loading `spec.url`.
    fn create(&self, spec: ViewSpec) -> AppResult<ViewId>;
    fn navigate(&self, id: ViewId, url: &str) -> AppResult<()>;
    /// Position in the host's content area, logical pixels.
    fn set_bounds(&self, id: ViewId, r: Rect) -> AppResult<()>;
    fn set_visible(&self, id: ViewId, visible: bool) -> AppResult<()>;
    fn close(&self, id: ViewId);
    fn set_zoom(&self, id: ViewId, factor: f64) -> AppResult<()>;
    fn devtools(&self, id: ViewId, open: bool) -> AppResult<()>;
    /// A Chrome DevTools Protocol call on the view (WebView2's `CallDevToolsProtocolMethod`).
    async fn cdp(&self, id: ViewId, method: &str, params: Value) -> AppResult<Value>;
    /// Deletes a profile's cookies, storage and cache.
    async fn clear_profile(&self, profile: &Profile) -> AppResult<()>;
    /// Zoom factor of the main window's UI (CSS px -> window px).
    /// Address of a DevTools front end for `id` that another view can load (docked DevTools); None when only the
    /// separate DevTools window is available (the view is not `debuggable`).
    async fn devtools_frontend(&self, _id: ViewId) -> AppResult<Option<String>> {
        Ok(None)
    }
    /// Moves keyboard focus to the app's own UI (for example after Ctrl+L in a browser page).
    fn focus_host(&self) {}
    fn ui_zoom(&self) -> f64 {
        1.0
    }
}

struct ViewsSlot(RwLock<Option<Arc<dyn EmbeddedViews>>>);

/// Installs the app's implementation (called once by the app crate).
pub fn set_views(services: &Services, views: Arc<dyn EmbeddedViews>) {
    *services.singleton("web:views", || ViewsSlot(RwLock::new(None))).0.write() = Some(views);
}

pub fn views(services: &Services) -> AppResult<Arc<dyn EmbeddedViews>> {
    services.singleton("web:views", || ViewsSlot(RwLock::new(None))).0.read().clone().ok_or_else(|| AppError::not_found("The window is not available."))
}

/// A native yes/no through the app's `Shell` (`window("confirm", {...})` → `true`). Anything else is a no.
pub async fn confirm(services: &Services, message: &str, detail: &str, ok_label: &str) -> bool {
    let shell = services.shell();
    let arg = serde_json::json!({ "message": message, "detail": detail, "ok": ok_label, "kind": "warning" });
    tokio::task::spawn_blocking(move || shell.window("confirm", arg)).await.ok().and_then(|r| r.ok()).map(|v| v == Value::Bool(true)).unwrap_or(false)
}

/// In-memory [`EmbeddedViews`] for tests: records calls, lets the test fire events and script CDP answers.
#[derive(Default)]
pub struct FakeViews {
    pub next: Mutex<ViewId>,
    pub views: Mutex<HashMap<ViewId, FakeView>>,
    pub windows: Mutex<HashMap<String, (WindowInfo, Option<Arc<dyn Fn() + Send + Sync>>)>>,
    pub calls: Mutex<Vec<String>>,
    /// Answers for `cdp` by method; missing methods answer `{}`.
    pub cdp_answers: Mutex<HashMap<String, Value>>,
    /// One-shot answers by method, used before `cdp_answers` (for calls that must answer differently in turn).
    pub cdp_queue: Mutex<HashMap<String, std::collections::VecDeque<Value>>>,
    pub fail_create: Mutex<bool>,
    /// What `devtools_frontend` answers.
    pub frontend: Mutex<Option<String>>,
}

pub struct FakeView {
    pub spec: ViewSpec,
    pub url: String,
    pub bounds: Rect,
    pub visible: bool,
    pub zoom: f64,
}

impl FakeViews {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }
    pub fn fire(&self, id: ViewId, e: ViewEvent) {
        let sink = self.views.lock().get(&id).map(|v| v.spec.events.clone());
        if let Some(s) = sink {
            s(id, e);
        }
    }
    pub fn ids(&self) -> Vec<ViewId> {
        let mut v: Vec<_> = self.views.lock().keys().copied().collect();
        v.sort();
        v
    }
    pub fn log(&self) -> Vec<String> {
        self.calls.lock().clone()
    }
    fn rec(&self, s: String) {
        self.calls.lock().push(s);
    }
    /// The user closes a window.
    pub fn user_close_window(&self, label: &str) {
        let cb = self.windows.lock().remove(label).and_then(|w| w.1);
        if let Some(cb) = cb {
            cb();
        }
    }
}

#[async_trait::async_trait]
impl EmbeddedViews for FakeViews {
    fn create_window(&self, spec: WindowSpec, _on_resize: Arc<dyn Fn(WindowInfo) + Send + Sync>, on_closed: Arc<dyn Fn() + Send + Sync>) -> AppResult<()> {
        self.rec(format!("window {}", spec.label));
        self.windows.lock().insert(spec.label, (WindowInfo { width: spec.width, height: spec.height, fullscreen: false }, Some(on_closed)));
        Ok(())
    }
    fn window(&self, label: &str, action: WindowAction) -> AppResult<WindowInfo> {
        self.rec(format!("window {label} {action:?}"));
        let mut w = self.windows.lock();
        if action == WindowAction::Close {
            return Ok(w.remove(label).map(|x| x.0).unwrap_or_default());
        }
        let e = w.get_mut(label).ok_or_else(|| AppError::not_found("no window"))?;
        match action {
            WindowAction::SetSize(a, b) => {
                e.0.width = a;
                e.0.height = b;
            }
            WindowAction::Fullscreen(on) => e.0.fullscreen = on.unwrap_or(!e.0.fullscreen),
            _ => {}
        }
        Ok(e.0)
    }
    async fn devtools_frontend(&self, id: ViewId) -> AppResult<Option<String>> {
        self.rec(format!("devtools frontend {id}"));
        Ok(self.frontend.lock().clone())
    }
    fn focus_host(&self) {
        self.rec("focus host".into());
    }
    fn create(&self, spec: ViewSpec) -> AppResult<ViewId> {
        if *self.fail_create.lock() {
            return Err(AppError::internal("fake create failure"));
        }
        let mut n = self.next.lock();
        *n += 1;
        let id = *n;
        self.rec(format!("create {id} {}", spec.url));
        let url = spec.url.clone();
        self.views.lock().insert(id, FakeView { spec, url, bounds: Rect::default(), visible: false, zoom: 1.0 });
        Ok(id)
    }
    fn navigate(&self, id: ViewId, url: &str) -> AppResult<()> {
        self.rec(format!("navigate {id} {url}"));
        if let Some(v) = self.views.lock().get_mut(&id) {
            v.url = url.to_string();
        }
        Ok(())
    }
    fn set_bounds(&self, id: ViewId, r: Rect) -> AppResult<()> {
        if let Some(v) = self.views.lock().get_mut(&id) {
            v.bounds = r;
        }
        Ok(())
    }
    fn set_visible(&self, id: ViewId, visible: bool) -> AppResult<()> {
        if let Some(v) = self.views.lock().get_mut(&id) {
            v.visible = visible;
        }
        Ok(())
    }
    fn close(&self, id: ViewId) {
        self.rec(format!("close {id}"));
        self.views.lock().remove(&id);
    }
    fn set_zoom(&self, id: ViewId, factor: f64) -> AppResult<()> {
        if let Some(v) = self.views.lock().get_mut(&id) {
            v.zoom = factor;
        }
        Ok(())
    }
    fn devtools(&self, id: ViewId, open: bool) -> AppResult<()> {
        self.rec(format!("devtools {id} {open}"));
        Ok(())
    }
    async fn cdp(&self, id: ViewId, method: &str, params: Value) -> AppResult<Value> {
        self.rec(format!("cdp {id} {method} {params}"));
        if let Some(v) = self.cdp_queue.lock().get_mut(method).and_then(|q| q.pop_front()) {
            return Ok(v);
        }
        Ok(self.cdp_answers.lock().get(method).cloned().unwrap_or_else(|| serde_json::json!({})))
    }
    async fn clear_profile(&self, profile: &Profile) -> AppResult<()> {
        self.rec(format!("clear {profile:?}"));
        Ok(())
    }
}
