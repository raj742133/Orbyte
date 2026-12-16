//! Live Chrome view (port of `live-chrome.ts`). A real headless Chrome in a throw-away, signed-out profile; its pages
//! render in the panel as screencast frames (`chrome:frame`) and receive forwarded mouse/keyboard input.
//!  - Loopback pages open freely. A document request to any other origin is paused (Fetch domain) and needs a native
//!    approval for that exact origin, once per session; refused requests fail. data/blob/about pass; the rest fail.
//!  - Downloads are denied, at most MAX_CHROME_TABS tabs, one Chrome process, frames only for the viewed tab.
//!  - Page content is untrusted and never reaches the app; only JPEG frames and tab titles/urls go to the renderer.
use crate::browser_policy::{hostname, is_loopback_host, origin, web_url_input_ok};
use crate::cdp::{Cdp, Chrome};
use crate::external_browser::{check_url, site_confirm, ConfirmFn};
use orbyte_core::{AppError, AppResult, Ctx, Empty, Perm, Router, Services};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

pub const MAX_CHROME_TABS: usize = 8;
const FRAME_GAP: Duration = Duration::from_millis(66);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Gate {
    Allow,
    Ask,
    Deny,
}

/// What a paused request may do: pass, ask the user, or fail.
pub fn gate_url(raw: &str, approved: &HashSet<String>) -> Gate {
    let lower = raw.to_ascii_lowercase();
    if lower.starts_with("about:") || lower.starts_with("data:") || lower.starts_with("blob:") {
        return Gate::Allow;
    }
    let Ok(u) = url::Url::parse(raw) else { return Gate::Deny };
    if u.scheme() != "http" && u.scheme() != "https" {
        return Gate::Deny;
    }
    if !u.username().is_empty() || u.password().is_some() {
        return Gate::Deny;
    }
    if is_loopback_host(&hostname(&u)) || approved.contains(&origin(&u)) {
        Gate::Allow
    } else {
        Gate::Ask
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct ChromeTabInfo {
    pub id: String,
    pub title: String,
    pub url: String,
}
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct ChromeState {
    pub running: bool,
    pub tabs: Vec<ChromeTabInfo>,
    pub active: Option<String>,
    pub message: Option<String>,
}

#[derive(Clone)]
struct Tab {
    id: String,
    session: String,
    title: String,
    url: String,
    width: u32,
    height: u32,
}

#[derive(Default)]
struct St {
    cdp: Option<Arc<Cdp>>,
    chrome: Option<Chrome>,
    tabs: Vec<Tab>,
    attaching: HashSet<String>,
    active: Option<String>,
    streaming: Option<String>,
    last_frame: Option<Instant>,
    message: Option<String>,
}

pub struct LiveChrome {
    services: Weak<Services>,
    me: Weak<LiveChrome>,
    st: Mutex<St>,
    approved: Mutex<HashSet<String>>,
    starting: tokio::sync::Mutex<()>,
    confirm: ConfirmFn,
    chrome_path: Option<std::path::PathBuf>,
}

fn cut(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

struct Holder(Arc<LiveChrome>);

impl LiveChrome {
    pub fn get(services: &Arc<Services>) -> Arc<LiveChrome> {
        let s = Arc::downgrade(services);
        let c = site_confirm(services);
        services.singleton("web:live-chrome", move || Holder(Self::new(s, c, None))).0.clone()
    }

    pub fn new(services: Weak<Services>, confirm: ConfirmFn, chrome_path: Option<std::path::PathBuf>) -> Arc<Self> {
        Arc::new_cyclic(|me| LiveChrome { services, me: me.clone(), st: Mutex::new(St::default()), approved: Mutex::new(HashSet::new()), starting: tokio::sync::Mutex::new(()), confirm, chrome_path })
    }

    pub fn state(&self) -> ChromeState {
        let st = self.st.lock();
        ChromeState {
            running: st.cdp.is_some(),
            tabs: st.tabs.iter().map(|t| ChromeTabInfo { id: t.id.clone(), title: cut(&t.title, 300), url: cut(&t.url, 2048) }).collect(),
            active: st.active.clone(),
            message: st.message.clone(),
        }
    }

    fn emit(&self) {
        if let Some(s) = self.services.upgrade() {
            if let Ok(v) = serde_json::to_value(self.state()) {
                s.emit("chrome:state-changed", v);
            }
        }
    }

    fn cdp(&self) -> AppResult<Arc<Cdp>> {
        self.st.lock().cdp.clone().ok_or_else(|| AppError::not_found("Chrome is not running"))
    }

    async fn send(&self, method: &str, params: Value, session: Option<&str>) -> AppResult<Value> {
        self.cdp()?.send(method, params, session).await
    }

    fn cleanup(&self) -> Option<Chrome> {
        let mut st = self.st.lock();
        if let Some(c) = st.cdp.take() {
            c.close();
        }
        st.tabs.clear();
        st.attaching.clear();
        st.active = None;
        st.streaming = None;
        st.chrome.take()
    }

    fn shutdown_chrome(chrome: Option<Chrome>) {
        if let Some(mut c) = chrome {
            crate::browser::spawn(async move { c.shutdown().await });
        }
    }

    async fn ensure(&self) -> AppResult<()> {
        if self.st.lock().cdp.is_some() {
            return Ok(());
        }
        let _g = self.starting.lock().await;
        if self.st.lock().cdp.is_some() {
            return Ok(());
        }
        self.st.lock().message = None;
        let mut chrome = Chrome::launch(self.chrome_path.as_deref(), "orbyte-live-").await?;
        let me = self.me.clone();
        let cdp = match Cdp::connect(
            &chrome.ws_url,
            Arc::new(move |m, p, sid| {
                if let Some(lc) = me.upgrade() {
                    lc.on_event(m, p, sid);
                }
            }),
        )
        .await
        {
            Ok(c) => c,
            Err(e) => {
                chrome.shutdown().await;
                return Err(e);
            }
        };
        {
            let mut st = self.st.lock();
            st.cdp = Some(cdp.clone());
            st.chrome = Some(chrome);
        }
        let _ = cdp.send("Browser.setDownloadBehavior", json!({ "behavior": "deny" }), None).await;
        if let Err(e) = cdp.send("Target.setDiscoverTargets", json!({ "discover": true }), None).await {
            Self::shutdown_chrome(self.cleanup());
            return Err(e);
        }
        // Chrome closing (or crashing) ends the session.
        let me = self.me.clone();
        let c2 = cdp.clone();
        tokio::spawn(async move {
            c2.wait_closed().await;
            if let Some(lc) = me.upgrade() {
                let ours = lc.st.lock().cdp.as_ref().map(|c| Arc::ptr_eq(c, &c2)).unwrap_or(false);
                if ours {
                    Self::shutdown_chrome(lc.cleanup());
                    lc.st.lock().message = Some("Chrome closed.".into());
                    lc.emit();
                }
            }
        });
        // Chrome does not always push title changes, so refresh titles and addresses once a second while it runs.
        let me = self.me.clone();
        let c3 = cdp.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(1)).await;
                let Some(lc) = me.upgrade() else { return };
                if !lc.st.lock().cdp.as_ref().map(|c| Arc::ptr_eq(c, &c3)).unwrap_or(false) {
                    return;
                }
                let Ok(r) = c3.send("Target.getTargets", json!({}), None).await else { continue };
                let mut changed = false;
                {
                    let mut st = lc.st.lock();
                    for i in r["targetInfos"].as_array().map(Vec::as_slice).unwrap_or(&[]) {
                        if let Some(t) = st.tabs.iter_mut().find(|t| Some(t.id.as_str()) == i["targetId"].as_str()) {
                            let title = i["title"].as_str().unwrap_or("").to_string();
                            let url = i["url"].as_str().unwrap_or("").to_string();
                            if t.title != title || t.url != url {
                                t.title = title;
                                t.url = url;
                                changed = true;
                            }
                        }
                    }
                }
                if changed {
                    lc.emit();
                }
            }
        });
        Ok(())
    }

    fn on_event(&self, method: String, p: Value, sid: Option<String>) {
        let me = self.me.clone();
        match method.as_str() {
            "Target.targetCreated" => {
                if p["targetInfo"]["type"] == "page" {
                    let id = p["targetInfo"]["targetId"].as_str().unwrap_or("").to_string();
                    tokio::spawn(async move {
                        if let Some(lc) = me.upgrade() {
                            let _ = lc.attach(id).await;
                        }
                    });
                }
            }
            "Target.targetInfoChanged" => {
                let mut hit = false;
                if let Some(t) = self.st.lock().tabs.iter_mut().find(|t| Some(t.id.as_str()) == p["targetInfo"]["targetId"].as_str()) {
                    t.title = p["targetInfo"]["title"].as_str().unwrap_or("").to_string();
                    t.url = p["targetInfo"]["url"].as_str().unwrap_or("").to_string();
                    hit = true;
                }
                if hit {
                    self.emit();
                }
            }
            "Target.targetDestroyed" => {
                let id = p["targetId"].as_str().unwrap_or("").to_string();
                let restart = {
                    let mut st = self.st.lock();
                    let before = st.tabs.len();
                    st.tabs.retain(|t| t.id != id);
                    if st.tabs.len() == before {
                        return;
                    }
                    if st.active.as_deref() == Some(&id) {
                        st.active = st.tabs.first().map(|t| t.id.clone());
                        st.streaming = None;
                        st.active.clone()
                    } else {
                        None
                    }
                };
                self.emit();
                if let Some(a) = restart {
                    tokio::spawn(async move {
                        if let Some(lc) = me.upgrade() {
                            lc.start_frames(&a).await;
                        }
                    });
                }
            }
            "Fetch.requestPaused" => {
                let sid = sid.unwrap_or_default();
                tokio::spawn(async move {
                    if let Some(lc) = me.upgrade() {
                        lc.gate(sid, p).await;
                    }
                });
            }
            "Page.screencastFrame" => {
                let sid = sid.unwrap_or_default();
                let ack = p["sessionId"].clone();
                let frame = {
                    let mut st = self.st.lock();
                    let tab = st.tabs.iter().find(|t| t.session == sid).cloned();
                    let now = Instant::now();
                    match tab {
                        Some(t) if st.streaming.as_deref() == Some(&t.id) && st.last_frame.map(|l| now - l >= FRAME_GAP).unwrap_or(true) => {
                            st.last_frame = Some(now);
                            Some(json!({ "tabId": t.id, "data": p["data"].as_str().unwrap_or(""), "width": t.width, "height": t.height }))
                        }
                        _ => None,
                    }
                };
                let s2 = sid.clone();
                tokio::spawn(async move {
                    if let Some(lc) = me.upgrade() {
                        let _ = lc.send("Page.screencastFrameAck", json!({ "sessionId": ack }), Some(&s2)).await;
                    }
                });
                if let (Some(f), Some(s)) = (frame, self.services.upgrade()) {
                    s.emit("chrome:frame", f);
                }
            }
            _ => {}
        }
    }

    async fn gate(&self, sid: String, p: Value) {
        let url = p["request"]["url"].as_str().unwrap_or("").to_string();
        let mut verdict = gate_url(&url, &self.approved.lock());
        if verdict == Gate::Ask {
            let o = url::Url::parse(&url).map(|u| origin(&u)).unwrap_or_default();
            if (self.confirm)(o.clone()).await {
                self.approved.lock().insert(o);
                verdict = Gate::Allow;
            } else {
                verdict = Gate::Deny;
                self.st.lock().message = Some(cut(&format!("{o} was not approved, so it was blocked."), 300));
                self.emit();
            }
        }
        let rid = p["requestId"].clone();
        let _ = if verdict == Gate::Allow {
            self.send("Fetch.continueRequest", json!({ "requestId": rid }), Some(&sid)).await
        } else {
            self.send("Fetch.failRequest", json!({ "requestId": rid, "errorReason": "BlockedByClient" }), Some(&sid)).await
        };
    }

    async fn stop_frames(&self) {
        let t = {
            let mut st = self.st.lock();
            let s = st.streaming.take();
            s.and_then(|id| st.tabs.iter().find(|t| t.id == id).cloned())
        };
        if let Some(t) = t {
            let _ = self.send("Page.stopScreencast", json!({}), Some(&t.session)).await;
        }
    }

    async fn start_frames(&self, id: &str) {
        let (t, streaming) = {
            let st = self.st.lock();
            (st.tabs.iter().find(|t| t.id == id).cloned(), st.streaming.clone())
        };
        let Some(t) = t else { return };
        if streaming.as_deref() == Some(id) {
            return;
        }
        if streaming.is_some() {
            self.stop_frames().await;
        }
        self.st.lock().streaming = Some(id.to_string());
        let _ = self.send("Page.bringToFront", json!({}), Some(&t.session)).await;
        let _ = self.send("Page.startScreencast", json!({ "format": "jpeg", "quality": 60, "maxWidth": t.width, "maxHeight": t.height, "everyNthFrame": 1 }), Some(&t.session)).await;
    }

    async fn attach(&self, target: String) -> AppResult<()> {
        let full = {
            let mut st = self.st.lock();
            if st.tabs.iter().any(|t| t.id == target) || st.attaching.contains(&target) {
                return Ok(());
            }
            let full = st.tabs.len() + st.attaching.len() >= MAX_CHROME_TABS;
            if !full {
                st.attaching.insert(target.clone());
            }
            full
        };
        if full {
            let _ = self.send("Target.closeTarget", json!({ "targetId": target }), None).await;
            return Ok(());
        }
        let r = self.send("Target.attachToTarget", json!({ "targetId": target, "flatten": true }), None).await;
        let Ok(r) = r else {
            self.st.lock().attaching.remove(&target);
            return Ok(());
        };
        let session = r["sessionId"].as_str().unwrap_or("").to_string();
        // The tab is usable only after its Page/Fetch/Emulation setup, so navigation always passes the Fetch gate.
        let _ = futures::future::join3(
            self.send("Page.enable", json!({}), Some(&session)),
            self.send("Fetch.enable", json!({ "patterns": [{ "resourceType": "Document" }] }), Some(&session)),
            self.send("Emulation.setDeviceMetricsOverride", json!({ "width": 1100, "height": 700, "deviceScaleFactor": 1, "mobile": false }), Some(&session)),
        )
        .await;
        let start = {
            let mut st = self.st.lock();
            st.attaching.remove(&target);
            if st.cdp.is_none() {
                return Ok(());
            }
            st.tabs.push(Tab { id: target.clone(), session, title: String::new(), url: String::new(), width: 1100, height: 700 });
            let active_ok = st.active.as_ref().map(|a| st.tabs.iter().any(|t| &t.id == a)).unwrap_or(false);
            if !active_ok {
                st.active = Some(target.clone());
            }
            st.active.as_deref() == Some(&target)
        };
        self.emit();
        if start {
            self.start_frames(&target).await;
        }
        Ok(())
    }

    fn tab(&self, id: Option<&str>) -> AppResult<Tab> {
        let st = self.st.lock();
        let id = id.map(str::to_string).or_else(|| st.active.clone()).unwrap_or_default();
        st.tabs.iter().find(|t| t.id == id).cloned().ok_or_else(|| AppError::not_found("No such tab"))
    }

    fn with_scheme(raw: &str) -> AppResult<url::Url> {
        check_url(&if raw.contains("://") { raw.to_string() } else { format!("http://{raw}") })
    }

    async fn wait_for_tab(&self, id: &str) {
        for _ in 0..50 {
            if self.st.lock().tabs.iter().any(|t| t.id == id) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    pub async fn open(&self, url: Option<String>) -> AppResult<ChromeState> {
        let u = url.as_deref().map(Self::with_scheme).transpose()?;
        self.ensure().await?;
        // Chrome starts with one about:blank page that discovery reports a moment later; wait for it.
        for _ in 0..40 {
            if !self.st.lock().tabs.is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        if self.st.lock().tabs.is_empty() {
            let r = self.send("Target.createTarget", json!({ "url": "about:blank" }), None).await?;
            self.wait_for_tab(r["targetId"].as_str().unwrap_or("")).await;
        }
        if let Some(u) = u {
            let t = self.tab(None).or_else(|_| self.st.lock().tabs.first().cloned().ok_or_else(|| AppError::not_found("No such tab")))?;
            self.send("Page.navigate", json!({ "url": u.as_str() }), Some(&t.session)).await?;
        }
        Ok(self.state())
    }

    pub async fn tab_action(&self, action: ChromeTabAction, id: Option<String>, url: Option<String>) -> AppResult<ChromeState> {
        self.ensure().await?;
        match action {
            ChromeTabAction::New => {
                if self.st.lock().tabs.len() >= MAX_CHROME_TABS {
                    return Err(AppError::validation(format!("At most {MAX_CHROME_TABS} tabs.")));
                }
                let u = url.as_deref().map(Self::with_scheme).transpose()?;
                let r = self.send("Target.createTarget", json!({ "url": "about:blank" }), None).await?;
                let tid = r["targetId"].as_str().unwrap_or("").to_string();
                self.wait_for_tab(&tid).await;
                let t = self.tab(Some(&tid))?;
                self.st.lock().active = Some(tid.clone());
                self.emit();
                self.start_frames(&tid).await;
                if let Some(u) = u {
                    self.send("Page.navigate", json!({ "url": u.as_str() }), Some(&t.session)).await?;
                }
            }
            ChromeTabAction::Select => {
                let t = self.tab(id.as_deref())?;
                self.st.lock().active = Some(t.id.clone());
                self.emit();
                self.start_frames(&t.id).await;
            }
            ChromeTabAction::Close => {
                let t = self.tab(id.as_deref())?;
                self.send("Target.closeTarget", json!({ "targetId": t.id }), None).await?;
            }
        }
        Ok(self.state())
    }

    pub async fn go(&self, raw: &str) -> AppResult<ChromeState> {
        let u = Self::with_scheme(raw)?;
        let t = self.tab(None)?;
        self.send("Page.navigate", json!({ "url": u.as_str() }), Some(&t.session)).await?;
        Ok(self.state())
    }

    pub async fn nav(&self, action: ChromeNavAction) -> AppResult<ChromeState> {
        let t = self.tab(None)?;
        match action {
            ChromeNavAction::Reload => {
                self.send("Page.reload", json!({}), Some(&t.session)).await?;
            }
            _ => {
                let h = self.send("Page.getNavigationHistory", json!({}), Some(&t.session)).await?;
                let i = h["currentIndex"].as_i64().unwrap_or(0) + if action == ChromeNavAction::Back { -1 } else { 1 };
                if i >= 0 {
                    if let Some(e) = h["entries"].as_array().and_then(|a| a.get(i as usize)) {
                        self.send("Page.navigateToHistoryEntry", json!({ "entryId": e["id"] }), Some(&t.session)).await?;
                    }
                }
            }
        }
        Ok(self.state())
    }

    pub async fn input(&self, i: ChromeInput) -> AppResult<()> {
        let t = self.tab(None)?;
        let s = Some(t.session.as_str());
        match i {
            ChromeInput::Resize { width, height } => {
                if let Some(x) = self.st.lock().tabs.iter_mut().find(|x| x.id == t.id) {
                    x.width = width;
                    x.height = height;
                }
                self.send("Emulation.setDeviceMetricsOverride", json!({ "width": width, "height": height, "deviceScaleFactor": 1, "mobile": false }), s).await?;
                if self.st.lock().streaming.as_deref() == Some(&t.id) {
                    self.stop_frames().await;
                    self.start_frames(&t.id).await;
                }
            }
            ChromeInput::Mouse { r#type, x, y, button, clicks, modifiers } => {
                let ty = match r#type {
                    MouseType::Move => "mouseMoved",
                    MouseType::Down => "mousePressed",
                    MouseType::Up => "mouseReleased",
                };
                let mv = r#type == MouseType::Move;
                let button = if mv { "none".to_string() } else { button.unwrap_or_else(|| "left".into()) };
                self.send("Input.dispatchMouseEvent", json!({ "type": ty, "x": x, "y": y, "button": button, "clickCount": if mv { 0 } else { clicks.unwrap_or(1) }, "modifiers": modifiers.unwrap_or(0) }), s).await?;
            }
            ChromeInput::Wheel { x, y, dx, dy } => {
                self.send("Input.dispatchMouseEvent", json!({ "type": "mouseWheel", "x": x, "y": y, "deltaX": dx, "deltaY": dy }), s).await?;
            }
            ChromeInput::Key { r#type, key, code, modifiers } => {
                let mods = modifiers.unwrap_or(0); // CDP bits: 1 alt, 2 ctrl, 4 meta, 8 shift
                let printable = key.chars().count() == 1 && mods & 6 == 0;
                let vk = key_code(&key).unwrap_or_else(|| if printable { key.to_uppercase().encode_utf16().next().unwrap_or(0) as u32 } else { 0 });
                let text = if key == "Enter" { Some("\r".to_string()) } else if printable { Some(key.clone()) } else { None };
                let code = code.unwrap_or_default();
                if r#type == KeyType::Down {
                    let mut p = json!({ "type": if text.is_some() { "keyDown" } else { "rawKeyDown" }, "key": key, "code": code, "windowsVirtualKeyCode": vk, "modifiers": mods });
                    if let Some(t) = text {
                        p["text"] = json!(t);
                    }
                    self.send("Input.dispatchKeyEvent", p, s).await?;
                } else {
                    self.send("Input.dispatchKeyEvent", json!({ "type": "keyUp", "key": key, "code": code, "windowsVirtualKeyCode": vk, "modifiers": mods }), s).await?;
                }
            }
        }
        Ok(())
    }

    pub fn stop(&self) -> ChromeState {
        Self::shutdown_chrome(self.cleanup());
        self.st.lock().message = None;
        self.emit();
        self.state()
    }

    pub fn dispose(&self) {
        Self::shutdown_chrome(self.cleanup());
    }
}

fn key_code(k: &str) -> Option<u32> {
    Some(match k {
        "Backspace" => 8,
        "Tab" => 9,
        "Enter" => 13,
        "Escape" => 27,
        "PageUp" => 33,
        "PageDown" => 34,
        "End" => 35,
        "Home" => 36,
        "ArrowLeft" => 37,
        "ArrowUp" => 38,
        "ArrowRight" => 39,
        "ArrowDown" => 40,
        "Delete" => 46,
        _ => return None,
    })
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ChromeTabAction {
    New,
    Select,
    Close,
}
#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ChromeNavAction {
    Back,
    Forward,
    Reload,
}
#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum MouseType {
    Move,
    Down,
    Up,
}
#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum KeyType {
    Down,
    Up,
}

/// `ChromeInput` (a strict discriminated union on `kind`).
#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub enum ChromeInput {
    Mouse {
        r#type: MouseType,
        x: f64,
        y: f64,
        #[serde(default)]
        button: Option<String>,
        #[serde(default)]
        clicks: Option<u32>,
        #[serde(default)]
        modifiers: Option<u32>,
    },
    Wheel {
        x: f64,
        y: f64,
        dx: f64,
        dy: f64,
    },
    Key {
        r#type: KeyType,
        key: String,
        #[serde(default)]
        code: Option<String>,
        #[serde(default)]
        modifiers: Option<u32>,
    },
    Resize {
        width: u32,
        height: u32,
    },
}

impl ChromeInput {
    /// The range checks of the Zod schema.
    pub fn validate(&self) -> AppResult<()> {
        let bad = |m: &str| Err(AppError::validation(format!("Invalid request: {m}")));
        let xy = |x: f64, y: f64| (0.0..=20000.0).contains(&x) && (0.0..=20000.0).contains(&y);
        match self {
            ChromeInput::Mouse { x, y, button, clicks, modifiers, .. } => {
                if !xy(*x, *y) {
                    return bad("x/y out of range");
                }
                if button.as_deref().map(|b| !["left", "middle", "right"].contains(&b)).unwrap_or(false) {
                    return bad("button");
                }
                if clicks.map(|c| !(1..=3).contains(&c)).unwrap_or(false) || modifiers.map(|m| m > 15).unwrap_or(false) {
                    return bad("clicks/modifiers");
                }
            }
            ChromeInput::Wheel { x, y, dx, dy } => {
                if !xy(*x, *y) || !(-5000.0..=5000.0).contains(dx) || !(-5000.0..=5000.0).contains(dy) {
                    return bad("wheel out of range");
                }
            }
            ChromeInput::Key { key, code, modifiers, .. } => {
                let n = key.chars().count();
                if n == 0 || n > 32 || code.as_ref().map(|c| c.chars().count() > 32).unwrap_or(false) || modifiers.map(|m| m > 15).unwrap_or(false) {
                    return bad("key");
                }
            }
            ChromeInput::Resize { width, height } => {
                if !(200..=4000).contains(width) || !(150..=4000).contains(height) {
                    return bad("size out of range");
                }
            }
        }
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct OpenReq {
    #[serde(default)]
    url: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TabReq {
    action: ChromeTabAction,
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    url: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct GoReq {
    url: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NavReq {
    action: ChromeNavAction,
}

fn check_id(id: &Option<String>) -> AppResult<()> {
    match id {
        Some(i) if i.is_empty() || i.chars().count() > 64 => Err(AppError::validation("Invalid request at id")),
        _ => Ok(()),
    }
}

pub fn register(r: &mut Router) {
    r.add("chrome:open", Perm::Write, |ctx: Ctx, req: OpenReq| async move {
        if let Some(u) = &req.url {
            web_url_input_ok(u)?;
        }
        LiveChrome::get(&ctx.services).open(req.url).await
    });
    r.add("chrome:state", Perm::Read, |ctx: Ctx, _: Empty| async move { Ok(LiveChrome::get(&ctx.services).state()) });
    r.add("chrome:tab", Perm::Write, |ctx: Ctx, req: TabReq| async move {
        check_id(&req.id)?;
        if let Some(u) = &req.url {
            web_url_input_ok(u)?;
        }
        LiveChrome::get(&ctx.services).tab_action(req.action, req.id, req.url).await
    });
    r.add("chrome:go", Perm::Write, |ctx: Ctx, req: GoReq| async move {
        web_url_input_ok(&req.url)?;
        LiveChrome::get(&ctx.services).go(&req.url).await
    });
    r.add("chrome:nav", Perm::Write, |ctx: Ctx, req: NavReq| async move { LiveChrome::get(&ctx.services).nav(req.action).await });
    r.add("chrome:input", Perm::Write, |ctx: Ctx, req: ChromeInput| async move {
        req.validate()?;
        LiveChrome::get(&ctx.services).input(req).await?;
        Ok(json!({}))
    });
    r.add("chrome:stop", Perm::Write, |ctx: Ctx, _: Empty| async move { Ok(LiveChrome::get(&ctx.services).stop()) });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gate_lets_loopback_and_inline_through() {
        let none = HashSet::new();
        for u in ["http://localhost:5173/", "http://127.0.0.1:3000/a?b=1", "http://[::1]:8080/", "about:blank", "data:text/html,hi", "blob:http://localhost:1/x"] {
            assert_eq!(gate_url(u, &none), Gate::Allow, "{u}");
        }
    }
    #[test]
    fn gate_asks_for_other_origins_and_remembers() {
        let none = HashSet::new();
        assert_eq!(gate_url("https://example.com/x", &none), Gate::Ask);
        let ok: HashSet<String> = ["https://example.com".to_string()].into();
        assert_eq!(gate_url("https://example.com/y", &ok), Gate::Allow);
        assert_eq!(gate_url("https://example.com:8443/y", &ok), Gate::Ask);
    }
    #[test]
    fn gate_denies_files_odd_schemes_credentials_and_junk() {
        let none = HashSet::new();
        for u in ["file:///C:/secret.txt", "chrome://settings", "javascript:alert(1)", "ftp://localhost/", "http://u:p@localhost:1/", "not a url"] {
            assert_eq!(gate_url(u, &none), Gate::Deny, "{u}");
        }
    }
    #[test]
    fn input_schema() {
        let p = |v: Value| serde_json::from_value::<ChromeInput>(v).map_err(|e| e.to_string()).and_then(|i| i.validate().map(|_| i).map_err(|e| e.message));
        assert!(p(json!({ "kind": "mouse", "type": "down", "x": 10, "y": 20 })).is_ok());
        assert!(p(json!({ "kind": "key", "type": "down", "key": "Enter" })).is_ok());
        assert!(p(json!({ "kind": "mouse", "type": "down", "x": -1, "y": 20 })).is_err());
        assert!(p(json!({ "kind": "resize", "width": 10, "height": 10 })).is_err());
        assert!(p(json!({ "kind": "eval", "code": "x" })).is_err());
        assert!(p(json!({ "kind": "key", "type": "up", "key": "a", "extra": 1 })).is_err());
    }

    #[tokio::test]
    async fn state_and_channels_without_chrome() {
        let s = Services::for_tests();
        let mut r = Router::new();
        register(&mut r);
        let v = r.dispatch(&s, "chrome:state", true, Value::Null).await;
        assert_eq!(v["data"], json!({ "running": false, "tabs": [], "active": null, "message": null }));
        assert_eq!(r.dispatch(&s, "chrome:go", true, json!({ "url": "https://a.com" })).await["code"], "NOT_FOUND");
        assert_eq!(r.dispatch(&s, "chrome:go", true, json!({ "url": "file:///C:/x" })).await["code"], "VALIDATION");
        assert_eq!(r.dispatch(&s, "chrome:input", true, json!({ "kind": "key", "type": "down", "key": "a" })).await["code"], "NOT_FOUND");
    }

    /// Drives a real headless Chrome/Edge: open a loopback page, get a frame and a tab title, then stop.
    #[tokio::test]
    async fn live_session_with_real_chrome() {
        let Some(chrome) = crate::sys::find_chrome() else { return };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            while let Ok((mut s, _)) = listener.accept().await {
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let _ = s.read(&mut buf).await;
                    let body = "<title>Live</title><body style='background:#c00'>hi</body>";
                    let _ = s.write_all(format!("HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len()).as_bytes()).await;
                });
            }
        });
        let emitter = Arc::new(orbyte_core::RecordingEmitter::default());
        let s = Services::new(emitter.clone(), Arc::new(orbyte_core::MemorySettings::default()), Arc::new(orbyte_core::MemorySecrets::default()), std::env::temp_dir(), std::env::temp_dir());
        let lc = LiveChrome::new(Arc::downgrade(&s), Arc::new(|_| Box::pin(async { false })), Some(chrome));
        let st = lc.open(Some(format!("127.0.0.1:{port}/"))).await.unwrap();
        assert!(st.running);
        let t0 = Instant::now();
        while t0.elapsed() < Duration::from_secs(15) && !(lc.state().tabs.iter().any(|t| t.title == "Live") && emitter.events.lock().iter().any(|(n, _)| n == "chrome:frame")) {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert!(lc.state().tabs.iter().any(|t| t.title == "Live"), "{:?}", lc.state());
        assert!(emitter.events.lock().iter().any(|(n, _)| n == "chrome:frame"));
        // A non-loopback origin is refused (confirm says no) and reported.
        lc.go("https://example.invalid/").await.unwrap();
        let t0 = Instant::now();
        while t0.elapsed() < Duration::from_secs(5) && lc.state().message.is_none() {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert!(lc.state().message.unwrap_or_default().contains("not approved"));
        let st = lc.stop();
        assert!(!st.running);
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}
