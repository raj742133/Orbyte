//! `EmbeddedViews` on Tauri child webviews (the `unstable` multi-webview API). Browser-tab pages are children of the
//! main window; Live Preview pages live in their own windows. WebView2 specifics (CDP calls and events, request
//! filtering) go through `with_webview`, which runs on the UI thread; answers come back over channels.
use orbyte_core::{AppError, AppResult};
use orbyte_web::views::{EmbeddedViews, Host, Profile, Rect, ViewEvent, ViewId, ViewSpec, WindowAction, WindowInfo, WindowSpec};
use parking_lot::Mutex;
use serde_json::Value;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::webview::{DownloadEvent, NewWindowResponse, PageLoadEvent, PermissionResponse};
use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, Webview, WebviewBuilder, WebviewUrl, WindowEvent};

struct Entry {
    wv: Webview,
    profile: Profile,
    /// Sign-in popups this page opened (window labels); closed with it.
    popups: Arc<Mutex<Vec<String>>>,
}

/// Popups a Browser-tab page may have open at once (Electron's MAX_POPUPS_PER_TAB).
const MAX_POPUPS: usize = 3;

/// A popup's size from window.open's features, clamped like Electron's `popupSize` (sign-in pages ask for ~500x600).
fn popup_size(f: &tauri::webview::NewWindowFeatures) -> (f64, f64) {
    let s = f.size();
    (s.map(|s| s.width).unwrap_or(500.0).clamp(320.0, 1000.0), s.map(|s| s.height).unwrap_or(640.0).clamp(360.0, 900.0))
}

pub struct TauriViews {
    app: AppHandle,
    user_data: PathBuf,
    next: Mutex<ViewId>,
    views: Mutex<HashMap<ViewId, Entry>>,
}

impl TauriViews {
    pub fn new(app: AppHandle, user_data: PathBuf) -> Arc<Self> {
        Arc::new(TauriViews { app, user_data, next: Mutex::new(0), views: Mutex::new(HashMap::new()) })
    }
    fn get(&self, id: ViewId) -> AppResult<Webview> {
        self.views.lock().get(&id).map(|e| e.wv.clone()).ok_or_else(|| AppError::not_found("That page is closed."))
    }
    fn host_window(&self, host: &Host) -> AppResult<tauri::Window> {
        let label = match host {
            Host::Main => "main",
            Host::Window(l) => l.as_str(),
        };
        self.app.get_window(label).ok_or_else(|| AppError::not_found("The window is closed."))
    }
    /// WebView2 environment folder of `debuggable` views (the Live Preview's pages).
    fn debug_dir(&self) -> PathBuf {
        self.user_data.join("webviews").join("preview-devtools")
    }

    fn profile_dir(&self, p: &Profile) -> Option<PathBuf> {
        p.dir_name().map(|d| self.user_data.join("webviews").join(d))
    }
}

fn info(w: &tauri::Window) -> WindowInfo {
    let scale = w.scale_factor().unwrap_or(1.0);
    let size = w.inner_size().map(|s| s.to_logical::<f64>(scale)).unwrap_or(LogicalSize::new(0.0, 0.0));
    WindowInfo { width: size.width, height: size.height, fullscreen: w.is_fullscreen().unwrap_or(false) }
}

fn file_name(url: &url::Url) -> String {
    url.path_segments().and_then(|mut s| s.next_back().map(str::to_string)).filter(|s| !s.is_empty()).unwrap_or_else(|| "download".into())
}

/// Builds a popup window for `opener` (a Browser-tab page). Its own window.open becomes tabs of the opener's browser.
#[allow(clippy::too_many_arguments)]
fn open_popup(
    app: &AppHandle,
    opener: ViewId,
    url: &url::Url,
    f: tauri::webview::NewWindowFeatures,
    popups: &Arc<Mutex<Vec<String>>>,
    guard: orbyte_web::views::UrlFilter,
    sink: orbyte_web::views::EventSink,
    user_agent: Option<&str>,
    filter: Option<orbyte_web::views::UrlFilter>,
) -> Option<tauri::WebviewWindow> {
    static N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let label = format!("orbyte-popup-{}", N.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
    let (w, h) = popup_size(&f);
    // The main window holds several webviews (it is not a WebviewWindow), so parent the popup by window handle.
    let main = app.get_window("main")?;
    let (s1, s2, s3) = (sink.clone(), sink.clone(), sink.clone());
    let mut b = tauri::WebviewWindowBuilder::new(app, &label, WebviewUrl::External(url.clone()))
        .window_features(f)
        .inner_size(w, h)
        .minimizable(false)
        .title("Sign in")
        .on_navigation(move |u| {
            let ok = guard(u.as_str());
            if !ok {
                s1(opener, ViewEvent::Blocked { url: u.to_string() });
            }
            ok
        })
        .on_new_window(move |u, _f| {
            s2(opener, ViewEvent::NewWindow { url: u.to_string() });
            NewWindowResponse::Deny
        })
        .on_download(move |_wv, e| {
            if let DownloadEvent::Requested { url, .. } = e {
                sink(opener, ViewEvent::DownloadBlocked { name: file_name(&url) });
            }
            false
        })
        .on_permission_request(|_wv, _kind| PermissionResponse::Deny)
        .on_document_title_changed(|wv, title| {
            let _ = wv.set_title(&title);
        })
        .disable_drag_drop_handler();
    if let Some(ua) = user_agent {
        b = b.user_agent(ua);
    }
    #[cfg(windows)]
    let b = b.parent_raw(main.hwnd().ok()?);
    #[cfg(not(windows))]
    let b = b.parent(&main).ok()?;
    let window = b.build().ok()?;
    // The same request filter as the tab (no requests to blocked addresses); no CDP events.
    #[cfg(windows)]
    {
        crate::webview2::attach(window.as_ref(), opener, filter, vec![], s3);
        // A sign-in popup closes itself (window.close()) when it is done.
        // Close after WebView2's callback returns (closing inside it breaks later events of the main window).
        let w = window.clone();
        crate::webview2::on_close_requested(window.as_ref(), move || {
            let w = w.clone();
            tauri::async_runtime::spawn(async move {
                let _ = w.close();
            });
        });
    }
    #[cfg(not(windows))]
    let _ = (filter, s3);
    popups.lock().push(label.clone());
    let popups = popups.clone();
    window.on_window_event(move |e| {
        if let WindowEvent::Destroyed = e {
            popups.lock().retain(|l| l != &label);
        }
    });
    Some(window)
}

#[async_trait::async_trait]
impl EmbeddedViews for TauriViews {
    fn create_window(&self, spec: WindowSpec, on_resize: Arc<dyn Fn(WindowInfo) + Send + Sync>, on_closed: Arc<dyn Fn() + Send + Sync>) -> AppResult<()> {
        if self.app.get_window(&spec.label).is_some() {
            return Err(AppError::validation("That window is already open."));
        }
        let (r, g, b) = crate::window::rgb(crate::window::window_colors(true).0);
        let w = tauri::window::WindowBuilder::new(&self.app, &spec.label)
            .title(&spec.title)
            .inner_size(spec.width, spec.height)
            .min_inner_size(320.0, 240.0)
            .background_color(tauri::window::Color(r, g, b, 255))
            .build()
            .map_err(AppError::internal)?;
        let w2 = w.clone();
        w.on_window_event(move |e| match e {
            WindowEvent::Resized(_) => on_resize(info(&w2)),
            WindowEvent::Destroyed => on_closed(),
            _ => {}
        });
        Ok(())
    }

    fn window(&self, label: &str, action: WindowAction) -> AppResult<WindowInfo> {
        let w = self.app.get_window(label).ok_or_else(|| AppError::not_found("The window is closed."))?;
        match action {
            WindowAction::SetSize(width, height) => w.set_size(LogicalSize::new(width, height)).map_err(AppError::internal)?,
            WindowAction::Fullscreen(on) => {
                let next = on.unwrap_or(!w.is_fullscreen().unwrap_or(false));
                w.set_fullscreen(next).map_err(AppError::internal)?
            }
            WindowAction::Close => {
                w.close().map_err(AppError::internal)?;
                return Ok(WindowInfo::default());
            }
            WindowAction::Info => {}
        }
        Ok(info(&w))
    }

    fn create(&self, spec: ViewSpec) -> AppResult<ViewId> {
        let win = self.host_window(&spec.host)?;
        let url = url::Url::parse(&spec.url).map_err(|_| AppError::validation("Invalid address."))?;
        let id = {
            let mut n = self.next.lock();
            *n += 1;
            *n
        };
        let sink = spec.events.clone();
        let guard = spec.navigation_guard.clone();
        let (s1, s2, s3, s4) = (sink.clone(), sink.clone(), sink.clone(), sink.clone());
        let popups: Arc<Mutex<Vec<String>>> = Arc::default();
        // Browser-tab pages (children of the main window) may open sign-in popups; Live Preview pages may not.
        let allow_popups = matches!(spec.host, Host::Main);
        let (app, popups2, guard2, sink2, ua2, filter2) = (self.app.clone(), popups.clone(), guard.clone(), sink.clone(), spec.user_agent.clone(), spec.request_filter.clone());
        let mut b = WebviewBuilder::new(format!("orbyte-view-{id}"), WebviewUrl::External(url))
            .on_navigation(move |u| {
                let ok = guard(u.as_str());
                if !ok {
                    s1(id, ViewEvent::Blocked { url: u.to_string() });
                }
                ok
            })
            .on_page_load(move |_wv, p| {
                let url = p.url().to_string();
                s2(id, if p.event() == PageLoadEvent::Started { ViewEvent::LoadStarted { url } } else { ViewEvent::LoadFinished { url } })
            })
            .on_document_title_changed(move |_wv, title| s3(id, ViewEvent::TitleChanged { title }))
            .on_new_window(move |u, f| {
                // window.open with a size ("popup,width=480,height=600") is a sign-in popup: a real child window linked
                // to its opener (window.opener, postMessage, window.close work), same profile and guards as the tab.
                // Links and plain window.open(url) become tabs (the browser handles NewWindow).
                let web = matches!(u.scheme(), "http" | "https");
                if allow_popups && web && f.size().is_some() && popups2.lock().len() < MAX_POPUPS {
                    match open_popup(&app, id, &u, f, &popups2, guard2.clone(), sink2.clone(), ua2.as_deref(), filter2.clone()) {
                        Some(window) => return NewWindowResponse::Create { window },
                        None => return NewWindowResponse::Deny,
                    }
                }
                s4(id, ViewEvent::NewWindow { url: u.to_string() });
                NewWindowResponse::Deny
            })
            .on_download(move |_wv, e| {
                if let DownloadEvent::Requested { url, .. } = e {
                    sink(id, ViewEvent::DownloadBlocked { name: file_name(&url) });
                }
                false
            })
            // Camera, microphone, location, notifications...: web pages get none of them.
            .on_permission_request(|_wv, _kind| PermissionResponse::Deny)
            .disable_drag_drop_handler();
        if let Some(ua) = &spec.user_agent {
            b = b.user_agent(ua);
        }
        b = match self.profile_dir(&spec.profile) {
            _ if spec.debuggable => b
                // Its own environment (browser arguments are per environment), still in memory only, with a local
                // DevTools port (port 0: Windows picks a free one, bound to 127.0.0.1) for docked DevTools.
                .data_directory(self.debug_dir())
                .incognito(true)
                .additional_browser_args("--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --remote-debugging-port=0"),
            Some(dir) => b.data_directory(dir),
            None => b.incognito(true),
        };
        let wv = win.add_child(b, LogicalPosition::new(0.0, 0.0), LogicalSize::new(1.0, 1.0)).map_err(AppError::internal)?;
        let _ = wv.hide();
        #[cfg(windows)]
        crate::webview2::attach(&wv, id, spec.request_filter.clone(), spec.cdp_events.clone(), spec.events.clone());
        #[cfg(windows)]
        if let Some(keys) = spec.keys.clone() {
            crate::webview2::on_keys(&wv, id, keys, spec.events.clone());
        }
        self.views.lock().insert(id, Entry { wv, profile: spec.profile, popups });
        Ok(id)
    }

    async fn devtools_frontend(&self, id: ViewId) -> AppResult<Option<String>> {
        // The browser writes its DevTools port to DevToolsActivePort in its data folder ("<port>\n/devtools/browser/<id>").
        let dir = self.debug_dir();
        let text = ["EBWebView/DevToolsActivePort", "DevToolsActivePort"].iter().find_map(|f| std::fs::read_to_string(dir.join(f)).ok());
        let Some(port) = text.and_then(|t| t.lines().next().and_then(|l| l.trim().parse::<u16>().ok())) else { return Ok(None) };
        let info = self.cdp(id, "Target.getTargetInfo", serde_json::json!({})).await?;
        let Some(target) = info.pointer("/targetInfo/targetId").and_then(serde_json::Value::as_str).filter(|t| t.chars().all(|c| c.is_ascii_alphanumeric())) else { return Ok(None) };
        Ok(Some(format!("http://127.0.0.1:{port}/devtools/inspector.html?ws=127.0.0.1:{port}/devtools/page/{target}")))
    }

    fn focus_host(&self) {
        if let Some(main) = self.app.get_webview("main") {
            let _ = main.set_focus();
        }
    }

    fn navigate(&self, id: ViewId, url: &str) -> AppResult<()> {
        let u = url::Url::parse(url).map_err(|_| AppError::validation("Invalid address."))?;
        self.get(id)?.navigate(u).map_err(AppError::internal)
    }

    fn set_bounds(&self, id: ViewId, r: Rect) -> AppResult<()> {
        let wv = self.get(id)?;
        let rect = tauri::Rect { position: LogicalPosition::new(r.x, r.y).into(), size: LogicalSize::new(r.width.max(1.0), r.height.max(1.0)).into() };
        wv.set_bounds(rect).map_err(AppError::internal)
    }

    fn set_visible(&self, id: ViewId, visible: bool) -> AppResult<()> {
        let wv = self.get(id)?;
        if visible { wv.show() } else { wv.hide() }.map_err(AppError::internal)
    }

    fn close(&self, id: ViewId) {
        if let Some(e) = self.views.lock().remove(&id) {
            for label in e.popups.lock().drain(..) {
                if let Some(w) = self.app.get_webview_window(&label) {
                    let _ = w.destroy();
                }
            }
            let _ = e.wv.close();
        }
    }

    fn set_zoom(&self, id: ViewId, factor: f64) -> AppResult<()> {
        self.get(id)?.set_zoom(factor.clamp(0.25, 5.0)).map_err(AppError::internal)
    }

    fn devtools(&self, id: ViewId, open: bool) -> AppResult<()> {
        let wv = self.get(id)?;
        if open {
            wv.open_devtools()
        } else {
            wv.close_devtools()
        }
        Ok(())
    }

    async fn cdp(&self, id: ViewId, method: &str, params: Value) -> AppResult<Value> {
        let wv = self.get(id)?;
        #[cfg(windows)]
        {
            crate::webview2::call(&wv, method, &params).await
        }
        #[cfg(not(windows))]
        {
            let _ = (wv, method, params);
            Err(AppError::new(orbyte_core::ErrorCode::ProviderFailed, "Not available on this platform."))
        }
    }

    async fn clear_profile(&self, profile: &Profile) -> AppResult<()> {
        let live: Vec<Webview> = self.views.lock().values().filter(|e| &e.profile == profile).map(|e| e.wv.clone()).collect();
        if let Some(wv) = live.first() {
            return wv.clear_all_browsing_data().map_err(AppError::internal);
        }
        if let Some(dir) = self.profile_dir(profile) {
            if dir.exists() {
                tokio::fs::remove_dir_all(&dir).await.map_err(AppError::internal)?;
            }
        }
        Ok(())
    }
}
