//! Browser tab (port of `browser.ts`): a normal, signed-in-capable browser for the user's own use, as embedded views
//! laid over the Browser view, in persistent profiles (logins and cookies survive restarts).
//!  - Separate from the agent: no tool or channel hands page content to a model, and nothing here reads page text.
//!  - Web addresses only (http/https, no credentials); downloads and every permission except clipboard-write are
//!    refused (the app's view implementation enforces downloads/permissions); links that open windows become tabs.
//!  - The renderer sends intent plus the page rectangle; this module owns the views and reports tab state back.
use crate::browser_policy::{browser_key, BrowserKeyAction, KeyInput, browser_request_allowed, browser_user_agent, favicon_data_url, hostname, is_ad_host, is_web_url, origin, resolve_address, tab_label, valid_profile_name, MAX_FAVICON_BYTES};
use crate::views::{self, EmbeddedViews, Host, Profile, Rect, ViewEvent, ViewId, ViewSpec};
use orbyte_core::{AppError, AppResult, Ctx, Empty, Perm, Router, Services};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::sync::{Arc, Weak};

pub const MAX_WEB_TABS: usize = 12;
const CHROME_MAJOR: &str = "142";

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WebTab {
    pub id: u64,
    pub title: String,
    pub url: String,
    pub loading: bool,
    pub can_go_back: bool,
    pub can_go_forward: bool,
    pub error: Option<String>,
    pub private: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub favicon: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WebState {
    pub tabs: Vec<WebTab>,
    pub active_tab: Option<u64>,
    pub notice: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub focus_address: Option<u64>,
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Bounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub visible: bool,
}

struct Tab {
    id: u64,
    view: ViewId,
    title: String,
    url: String,
    loading: bool,
    error: Option<String>,
    private: bool,
    profile: Option<String>,
    favicon: Option<String>,
    fav_gen: u64,
    can_back: bool,
    can_fwd: bool,
}

#[derive(Default)]
struct State {
    tabs: Vec<Tab>,
    active: Option<u64>,
    next_id: u64,
    notice: Option<String>,
    bounds: Option<Bounds>,
    private_n: u64,
    focus_address: u64,
    disposed: bool,
}

pub struct WebBrowser {
    services: Weak<Services>,
    state: Mutex<State>,
    me: Weak<WebBrowser>,
}

fn cut(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

impl WebBrowser {
    pub fn get(services: &Arc<Services>) -> Arc<WebBrowser> {
        let s = Arc::downgrade(services);
        services.singleton("web:browser", move || Holder(Arc::new_cyclic(|me| WebBrowser { services: s, state: Mutex::new(State { next_id: 1, ..Default::default() }), me: me.clone() }))).0.clone()
    }

    fn services(&self) -> Option<Arc<Services>> {
        self.services.upgrade()
    }
    fn views(&self) -> AppResult<Arc<dyn EmbeddedViews>> {
        let s = self.services().ok_or_else(|| AppError::not_found("The window is not available."))?;
        views::views(&s)
    }

    pub fn snapshot(&self) -> WebState {
        let st = self.state.lock();
        Self::snap(&st)
    }
    fn snap(st: &State) -> WebState {
        WebState {
            tabs: st
                .tabs
                .iter()
                .map(|t| WebTab {
                    id: t.id,
                    title: cut(&tab_label(&t.title, &t.url), 300),
                    url: cut(&t.url, 2048),
                    loading: t.loading,
                    can_go_back: t.can_back,
                    can_go_forward: t.can_fwd,
                    error: t.error.clone(),
                    private: t.private,
                    profile: t.profile.clone(),
                    favicon: t.favicon.clone(),
                })
                .collect(),
            active_tab: st.active,
            notice: st.notice.clone(),
            focus_address: if st.focus_address > 0 { Some(st.focus_address) } else { None },
        }
    }

    fn emit(&self) {
        let (snap, disposed) = {
            let st = self.state.lock();
            (Self::snap(&st), st.disposed)
        };
        if disposed {
            return;
        }
        if let (Some(s), Ok(v)) = (self.services(), serde_json::to_value(snap)) {
            s.emit("web:state-changed", v);
        }
    }

    fn say(&self, text: Option<&str>) {
        self.state.lock().notice = text.map(|t| cut(t, 300));
        self.emit();
    }

    /// Puts the active tab at the rectangle the renderer reported (CSS px -> window px when the UI is zoomed).
    fn layout(&self) {
        let Ok(v) = self.views() else { return };
        let zoom = v.ui_zoom();
        let (tabs, active, bounds) = {
            let st = self.state.lock();
            (st.tabs.iter().map(|t| (t.id, t.view)).collect::<Vec<_>>(), st.active, st.bounds)
        };
        for (id, view) in tabs {
            let show = Some(id) == active && bounds.map(|b| b.visible && b.width > 1.0 && b.height > 1.0).unwrap_or(false);
            if show {
                let b = bounds.unwrap();
                let _ = v.set_bounds(view, Rect { x: (b.x * zoom).round(), y: (b.y * zoom).round(), width: (b.width * zoom).round(), height: (b.height * zoom).round() });
            }
            let _ = v.set_visible(view, show);
        }
    }

    fn add_tab(&self, url: &str, activate: bool, private: bool, profile_name: Option<String>) -> AppResult<u64> {
        let v = self.views()?;
        if self.state.lock().tabs.len() >= MAX_WEB_TABS {
            return Err(AppError::validation(format!("At most {MAX_WEB_TABS} browser tabs can be open.")));
        }
        let profile = if private {
            let mut st = self.state.lock();
            st.private_n += 1;
            Profile::Ephemeral(format!("orbyte-private-{}", st.private_n))
        } else if let Some(n) = &profile_name {
            if !valid_profile_name(n) {
                return Err(AppError::validation("Profile names use lowercase letters, digits and dashes."));
            }
            Profile::Named(n.clone())
        } else {
            Profile::Browser
        };
        let me = self.me.clone();
        let spec = ViewSpec {
            host: Host::Main,
            url: url.to_string(),
            profile,
            user_agent: Some(browser_user_agent(CHROME_MAJOR, std::env::consts::OS)),
            navigation_guard: Arc::new(|u: &str| is_web_url(u) || u == "about:blank"),
            request_filter: Some(Arc::new(browser_request_allowed)),
            cdp_events: vec![],
            debuggable: false,
            // Browser shortcuts while the page has focus (the page would get them otherwise), as in Electron.
            keys: Some(Arc::new(|i: &KeyInput| browser_key(i, cfg!(target_os = "macos")).is_some())),
            events: Arc::new(move |view, e| {
                if let Some(b) = me.upgrade() {
                    b.on_event(view, e);
                }
            }),
        };
        let view = v.create(spec)?;
        let id = {
            let mut st = self.state.lock();
            let id = st.next_id;
            st.next_id += 1;
            st.tabs.push(Tab { id, view, title: String::new(), url: url.to_string(), loading: true, error: None, private, profile: if private { None } else { profile_name }, favicon: None, fav_gen: 0, can_back: false, can_fwd: false });
            if activate {
                st.active = Some(id);
            }
            id
        };
        self.layout();
        self.emit();
        Ok(id)
    }

    fn close_tab(&self, id: u64) {
        let view = {
            let mut st = self.state.lock();
            let Some(i) = st.tabs.iter().position(|t| t.id == id) else { return };
            let tab = st.tabs.remove(i);
            if st.active == Some(id) {
                st.active = st.tabs.get(i).or_else(|| if i > 0 { st.tabs.get(i - 1) } else { None }).map(|t| t.id);
            }
            tab.view
        };
        if let Ok(v) = self.views() {
            v.close(view);
        }
    }

    fn tab_of_view(&self, view: ViewId) -> Option<u64> {
        self.state.lock().tabs.iter().find(|t| t.view == view).map(|t| t.id)
    }

    /// View events arrive on the UI thread: update state, and move anything that calls back into the views to a task.
    fn on_event(&self, view: ViewId, e: ViewEvent) {
        let Some(id) = self.tab_of_view(view) else { return };
        match e {
            ViewEvent::LoadStarted { url } => {
                {
                    let mut st = self.state.lock();
                    if let Some(t) = st.tabs.iter_mut().find(|t| t.id == id) {
                        t.loading = true;
                        t.error = None;
                        if same_origin(&url, &t.url) == Some(false) {
                            t.favicon = None; // another site: its icon arrives after the load
                        }
                        if is_web_url(&url) {
                            t.url = url;
                        }
                    }
                }
                self.emit();
            }
            ViewEvent::LoadFinished { url } => {
                {
                    let mut st = self.state.lock();
                    if let Some(t) = st.tabs.iter_mut().find(|t| t.id == id) {
                        t.loading = false;
                        if !url.is_empty() {
                            t.url = url;
                        }
                    }
                }
                self.emit();
                self.spawn_refresh(id, true);
            }
            ViewEvent::TitleChanged { title } => {
                if let Some(t) = self.state.lock().tabs.iter_mut().find(|t| t.id == id) {
                    t.title = cut(&title, 300);
                }
                self.emit();
            }
            ViewEvent::NewWindow { url } => {
                if !is_web_url(&url) {
                    self.say(Some("A page tried to open something that is not a web address; it was blocked."));
                    return;
                }
                let (private, profile) = self.state.lock().tabs.iter().find(|t| t.id == id).map(|t| (t.private, t.profile.clone())).unwrap_or((false, None));
                let me = self.me.clone();
                spawn(async move {
                    if let Some(b) = me.upgrade() {
                        if let Err(e) = b.add_tab(&url, true, private, profile) {
                            b.say(Some(&e.message));
                        }
                    }
                });
            }
            ViewEvent::Blocked { url } => {
                if !is_web_url(&url) {
                    self.say(Some("Only http and https pages can be opened here; that link was blocked."));
                }
            }
            ViewEvent::DownloadBlocked { name } => self.say(Some(&format!("Downloads are blocked in the Orbyte browser ({}).", cut(&name, 120)))),
            ViewEvent::Crashed { reason } => {
                if let Some(t) = self.state.lock().tabs.iter_mut().find(|t| t.id == id) {
                    t.loading = false;
                    t.error = Some(cut(&format!("The page crashed ({reason}). Reload to try again."), 300));
                }
                self.emit();
            }
            ViewEvent::Cdp { .. } => {}
            ViewEvent::Key { input } => {
                let Some(action) = browser_key(&input, cfg!(target_os = "macos")) else { return };
                let me = self.me.clone();
                spawn(async move {
                    if let Some(b) = me.upgrade() {
                        b.on_key(id, view, action).await;
                    }
                });
            }
        }
    }

    /// A browser shortcut pressed inside tab `id`'s page.
    async fn on_key(&self, id: u64, view: ViewId, action: BrowserKeyAction) {
        use BrowserKeyAction::*;
        let Ok(v) = self.views() else { return };
        let (private, profile) = self.state.lock().tabs.iter().find(|t| t.id == id).map(|t| (t.private, t.profile.clone())).unwrap_or((false, None));
        let r = match action {
            New => self.add_tab("about:blank", true, private, if private { None } else { profile }).map(|_| ()),
            Private => self.add_tab("about:blank", true, true, None).map(|_| ()),
            Close => {
                self.close_tab(id);
                Ok(())
            }
            Reload => history_step(&*v, view, NavAction::Reload).await,
            Back => history_step(&*v, view, NavAction::Back).await,
            Forward => history_step(&*v, view, NavAction::Forward).await,
            Next | Prev => {
                let mut st = self.state.lock();
                let n = st.tabs.len();
                if let (true, Some(i)) = (n > 1, st.tabs.iter().position(|t| t.id == id)) {
                    st.active = Some(st.tabs[(i + if action == Next { 1 } else { n - 1 }) % n].id);
                }
                Ok(())
            }
            Address => {
                self.state.lock().focus_address += 1;
                v.focus_host();
                Ok(())
            }
        };
        if let Err(e) = r {
            self.say(Some(&e.message));
        }
        self.layout();
        self.emit();
    }

    /// Back/forward availability (and the favicon after a load), read from the view in a task.
    fn spawn_refresh(&self, id: u64, favicon: bool) {
        let me = self.me.clone();
        spawn(async move {
            let Some(b) = me.upgrade() else { return };
            b.refresh_history(id).await;
            if favicon {
                b.load_favicon(id).await;
            }
        });
    }

    async fn refresh_history(&self, id: u64) {
        let Ok(v) = self.views() else { return };
        let Some(view) = self.state.lock().tabs.iter().find(|t| t.id == id).map(|t| t.view) else { return };
        if let Ok(h) = v.cdp(view, "Page.getNavigationHistory", json!({})).await {
            let cur = h["currentIndex"].as_i64().unwrap_or(0);
            let n = h["entries"].as_array().map(|a| a.len() as i64).unwrap_or(0);
            if let Some(t) = self.state.lock().tabs.iter_mut().find(|t| t.id == id) {
                t.can_back = cur > 0;
                t.can_fwd = cur + 1 < n;
            }
            self.emit();
        }
    }

    /// The tab strip shows each tab's icon. Fetched without cookies (ad hosts skipped), capped in size and type, and
    /// handed over as a data URL; any failure leaves the generic globe.
    async fn load_favicon(&self, id: u64) {
        let Ok(v) = self.views() else { return };
        let (view, page, gen) = {
            let mut st = self.state.lock();
            let Some(t) = st.tabs.iter_mut().find(|t| t.id == id) else { return };
            t.fav_gen += 1;
            (t.view, t.url.clone(), t.fav_gen)
        };
        let declared = v
            .cdp(view, "Runtime.evaluate", json!({ "expression": "(()=>{const l=document.querySelector('link[rel~=\"icon\"]');return l&&l.href?String(l.href):''})()", "returnByValue": true }))
            .await
            .ok()
            .and_then(|r| r["result"]["value"].as_str().map(str::to_string))
            .filter(|u| is_web_url(u));
        let icon = declared.or_else(|| url::Url::parse(&page).ok().filter(|u| u.scheme().starts_with("http")).map(|u| format!("{}/favicon.ico", origin(&u))));
        let Some(icon) = icon else { return };
        if url::Url::parse(&icon).map(|u| is_ad_host(&hostname(&u))).unwrap_or(true) {
            return;
        }
        let Some(data) = fetch_favicon(&icon).await else { return };
        if let Some(t) = self.state.lock().tabs.iter_mut().find(|t| t.id == id) {
            if t.fav_gen == gen {
                t.favicon = Some(data);
            }
        }
        self.emit();
    }

    fn current_view(&self) -> Option<ViewId> {
        let st = self.state.lock();
        st.tabs.iter().find(|t| Some(t.id) == st.active).map(|t| t.view)
    }

    /// Address-bar text -> navigate the active tab (or open the first tab).
    pub fn go(&self, input: &str) -> AppResult<WebState> {
        self.state.lock().notice = None;
        let url = match resolve_address(input) {
            Ok(u) => u,
            Err(reason) => {
                self.state.lock().notice = Some(reason);
                return Ok(self.snapshot());
            }
        };
        let cur = {
            let mut st = self.state.lock();
            let active = st.active;
            st.tabs.iter_mut().find(|t| Some(t.id) == active).map(|t| {
                t.url = url.clone();
                t.error = None;
                t.view
            })
        };
        match cur {
            Some(view) => {
                self.views()?.navigate(view, &url)?;
                self.emit();
            }
            None => {
                self.add_tab(&url, true, false, None)?;
            }
        }
        Ok(self.snapshot())
    }

    pub fn tab(&self, action: TabAction, id: Option<u64>, profile: Option<String>) -> AppResult<WebState> {
        self.state.lock().notice = None;
        match action {
            TabAction::New => {
                self.add_tab("about:blank", true, false, profile)?;
            }
            TabAction::Private => {
                self.add_tab("about:blank", true, true, None)?;
            }
            TabAction::Select => {
                let mut st = self.state.lock();
                let target = id.or(st.active);
                if st.tabs.iter().any(|t| Some(t.id) == target) {
                    st.active = target;
                }
            }
            TabAction::Close => {
                if let Some(id) = id {
                    self.close_tab(id);
                }
            }
        }
        self.layout();
        self.emit();
        Ok(self.snapshot())
    }

    pub async fn nav(&self, action: NavAction) -> AppResult<WebState> {
        self.state.lock().notice = None;
        if let (Some(view), Ok(v)) = (self.current_view(), self.views()) {
            let _ = history_step(&*v, view, action).await;
        }
        self.emit();
        Ok(self.snapshot())
    }

    pub fn set_bounds(&self, b: Bounds) {
        self.state.lock().bounds = Some(b);
        self.layout();
    }

    /// Wipes a saved profile (logins, cookies, cache) after a native confirmation, and closes that profile's tabs.
    pub async fn clear(&self, profile_name: Option<String>) -> AppResult<WebState> {
        let Some(s) = self.services() else { return Ok(self.snapshot()) };
        let yes = views::confirm(
            &s,
            "Clear the Browser tab's saved data?",
            "This signs you out of every site in the Browser tab and deletes its cookies and cache. Open tabs are closed. It cannot be undone.",
            "Clear browsing data",
        )
        .await;
        if !yes {
            return Ok(self.snapshot());
        }
        let ids: Vec<u64> = self.state.lock().tabs.iter().filter(|t| !t.private && t.profile == profile_name).map(|t| t.id).collect();
        for id in ids {
            self.close_tab(id);
        }
        let profile = match profile_name {
            Some(n) if valid_profile_name(&n) => Profile::Named(n),
            Some(_) => return Err(AppError::validation("Profile names use lowercase letters, digits and dashes.")),
            None => Profile::Browser,
        };
        self.views()?.clear_profile(&profile).await?;
        self.layout();
        self.say(Some("Browsing data cleared."));
        Ok(self.snapshot())
    }

    pub fn dispose(&self) {
        self.state.lock().disposed = true;
        let ids: Vec<u64> = self.state.lock().tabs.iter().map(|t| t.id).collect();
        for id in ids {
            self.close_tab(id);
        }
    }
}

struct Holder(Arc<WebBrowser>);

fn same_origin(a: &str, b: &str) -> Option<bool> {
    let a = url::Url::parse(a).ok()?;
    let b = url::Url::parse(b).ok()?;
    Some(origin(&a) == origin(&b))
}

pub(crate) fn spawn<F: std::future::Future<Output = ()> + Send + 'static>(f: F) {
    if let Ok(h) = tokio::runtime::Handle::try_current() {
        h.spawn(f);
    } else if let Some(h) = crate::RUNTIME.get() {
        h.spawn(f);
    }
}

/// Back / forward / reload / stop through CDP (same calls the TS code makes on `navigationHistory`).
pub(crate) async fn history_step(v: &dyn EmbeddedViews, view: ViewId, action: NavAction) -> AppResult<()> {
    match action {
        NavAction::Reload => v.cdp(view, "Page.reload", json!({})).await.map(|_| ()),
        NavAction::Stop => v.cdp(view, "Page.stopLoading", json!({})).await.map(|_| ()),
        NavAction::Back | NavAction::Forward => {
            let h = v.cdp(view, "Page.getNavigationHistory", json!({})).await?;
            let cur = h["currentIndex"].as_i64().unwrap_or(0);
            let next = cur + if action == NavAction::Back { -1 } else { 1 };
            if next < 0 {
                return Ok(());
            }
            if let Some(e) = h["entries"].as_array().and_then(|a| a.get(next as usize)) {
                v.cdp(view, "Page.navigateToHistoryEntry", json!({ "entryId": e["id"] })).await?;
            }
            Ok(())
        }
    }
}

async fn fetch_favicon(url: &str) -> Option<String> {
    let client = reqwest::Client::builder().timeout(std::time::Duration::from_secs(10)).redirect(reqwest::redirect::Policy::limited(3)).build().ok()?;
    let mut r = client.get(url).send().await.ok()?;
    if !r.status().is_success() || r.content_length().unwrap_or(0) as usize > MAX_FAVICON_BYTES {
        return None;
    }
    let ct = r.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    let mut buf = Vec::new();
    while let Ok(Some(chunk)) = r.chunk().await {
        buf.extend_from_slice(&chunk);
        if buf.len() > MAX_FAVICON_BYTES {
            return None;
        }
    }
    favicon_data_url(&ct, &buf)
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum TabAction {
    New,
    Private,
    Select,
    Close,
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum NavAction {
    Back,
    Forward,
    Reload,
    Stop,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct GoReq {
    input: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TabReq {
    action: TabAction,
    #[serde(default)]
    id: Option<u64>,
    #[serde(default)]
    profile: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NavReq {
    action: NavAction,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ClearReq {
    #[serde(default)]
    profile: Option<String>,
}

fn check_profile(p: &Option<String>) -> AppResult<()> {
    match p {
        Some(n) if !valid_profile_name(n) => Err(AppError::validation("Invalid request at profile: invalid profile name")),
        _ => Ok(()),
    }
}

pub fn register(r: &mut Router) {
    r.add("web:state", Perm::Read, |ctx: Ctx, _: Empty| async move { Ok(WebBrowser::get(&ctx.services).snapshot()) });
    r.add("web:go", Perm::Write, |ctx: Ctx, req: GoReq| async move {
        if req.input.is_empty() || req.input.chars().count() > 2048 {
            return Err(AppError::validation("Invalid request at input: must be 1 to 2048 characters"));
        }
        WebBrowser::get(&ctx.services).go(&req.input)
    });
    r.add("web:tab", Perm::Write, |ctx: Ctx, req: TabReq| async move {
        check_profile(&req.profile)?;
        WebBrowser::get(&ctx.services).tab(req.action, req.id, req.profile)
    });
    r.add("web:nav", Perm::Write, |ctx: Ctx, req: NavReq| async move { WebBrowser::get(&ctx.services).nav(req.action).await });
    r.add("web:bounds", Perm::Read, |ctx: Ctx, b: Bounds| async move {
        for v in [b.x, b.y, b.width, b.height] {
            if !(0.0..=20_000.0).contains(&v) {
                return Err(AppError::validation("Invalid request at bounds: out of range"));
            }
        }
        WebBrowser::get(&ctx.services).set_bounds(b);
        Ok(json!({}))
    });
    r.add("web:clear", Perm::Write, |ctx: Ctx, req: ClearReq| async move {
        check_profile(&req.profile)?;
        WebBrowser::get(&ctx.services).clear(req.profile).await
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_util::*;
    use crate::views::FakeViews;

    #[tokio::test]
    async fn go_opens_a_tab_and_lays_it_out() {
        let (s, r, fake) = setup();
        let v = r.dispatch(&s, "web:go", true, json!({ "input": "example.com" })).await;
        assert_eq!(v["ok"], true, "{v}");
        assert_eq!(v["data"]["tabs"][0]["url"], "https://example.com/");
        assert_eq!(v["data"]["activeTab"], 1);
        assert_eq!(fake.ids(), vec![1]);
        r.dispatch(&s, "web:bounds", true, json!({ "x": 10, "y": 40, "width": 800, "height": 600, "visible": true })).await;
        let fv = fake.views.lock();
        let fv = fv.get(&1).unwrap();
        assert!(fv.visible);
        assert_eq!(fv.bounds, Rect { x: 10.0, y: 40.0, width: 800.0, height: 600.0 });
        assert_eq!(fv.spec.profile, Profile::Browser);
        assert!(!(fv.spec.navigation_guard)("file:///C:/x"));
        assert!((fv.spec.navigation_guard)("https://a.com/"));
        assert!(!(fv.spec.request_filter.as_ref().unwrap())("https://ad.doubleclick.net/x"));
    }

    #[tokio::test]
    async fn refused_addresses_become_a_notice() {
        let (s, r, fake) = setup();
        let v = r.dispatch(&s, "web:go", true, json!({ "input": "javascript:alert(1)" })).await;
        assert!(v["data"]["notice"].as_str().unwrap().contains("Only http and https"));
        assert!(fake.ids().is_empty());
        assert_eq!(r.dispatch(&s, "web:go", true, json!({ "input": "" })).await["code"], "VALIDATION");
        assert_eq!(r.dispatch(&s, "web:tab", true, json!({ "action": "eval" })).await["code"], "VALIDATION");
        assert_eq!(r.dispatch(&s, "web:tab", true, json!({ "action": "new", "profile": "Bad Name" })).await["code"], "VALIDATION");
        assert_eq!(r.dispatch(&s, "web:bounds", true, json!({ "x": -1, "y": 0, "width": 1, "height": 1, "visible": true })).await["code"], "VALIDATION");
    }

    #[tokio::test]
    async fn tabs_private_profiles_limits_and_close() {
        let (s, r, fake) = setup();
        r.dispatch(&s, "web:tab", true, json!({ "action": "new" })).await;
        let v = r.dispatch(&s, "web:tab", true, json!({ "action": "private" })).await;
        assert_eq!(v["data"]["tabs"][1]["private"], true);
        let v = r.dispatch(&s, "web:tab", true, json!({ "action": "new", "profile": "work" })).await;
        assert_eq!(v["data"]["tabs"][2]["profile"], "work");
        assert_eq!(fake.views.lock().get(&3).unwrap().spec.profile, Profile::Named("work".into()));
        assert!(matches!(fake.views.lock().get(&2).unwrap().spec.profile, Profile::Ephemeral(_)));
        let v = r.dispatch(&s, "web:tab", true, json!({ "action": "close", "id": 3 })).await;
        assert_eq!(v["data"]["activeTab"], 2);
        for _ in 0..10 {
            r.dispatch(&s, "web:tab", true, json!({ "action": "new" })).await;
        }
        let v = r.dispatch(&s, "web:tab", true, json!({ "action": "new" })).await;
        assert_eq!(v["code"], "VALIDATION");
        assert!(fake.log().contains(&"close 3".to_string()));
    }

    #[tokio::test]
    async fn view_events_update_state_and_new_windows_become_tabs() {
        let (s, r, fake) = setup();
        r.dispatch(&s, "web:go", true, json!({ "input": "https://a.com" })).await;
        fake.fire(1, ViewEvent::TitleChanged { title: " A page ".into() });
        fake.fire(1, ViewEvent::LoadFinished { url: "https://a.com/x".into() });
        let st = WebBrowser::get(&s).snapshot();
        assert_eq!(st.tabs[0].title, "A page");
        assert_eq!(st.tabs[0].url, "https://a.com/x");
        assert!(!st.tabs[0].loading);
        fake.fire(1, ViewEvent::NewWindow { url: "file:///C:/x".into() });
        assert!(WebBrowser::get(&s).snapshot().notice.unwrap().contains("not a web address"));
        fake.fire(1, ViewEvent::NewWindow { url: "https://b.com/".into() });
        wait_for(|| WebBrowser::get(&s).snapshot().tabs.len() == 2).await;
        fake.fire(1, ViewEvent::DownloadBlocked { name: "x.exe".into() });
        assert!(WebBrowser::get(&s).snapshot().notice.unwrap().contains("Downloads are blocked"));
        let events = recorded(&s);
        assert!(events.iter().any(|(n, _)| n == "web:state-changed"));
    }

    fn key(k: &str, control: bool, shift: bool, alt: bool) -> KeyInput {
        KeyInput { key_down: true, key: k.into(), control, meta: false, alt, shift }
    }

    #[tokio::test]
    async fn shortcuts_pressed_inside_a_page_act_on_the_browser() {
        let (s, r, fake) = setup();
        r.dispatch(&s, "web:go", true, json!({ "input": "https://a.com" })).await;
        let b = WebBrowser::get(&s);
        // The page keeps ordinary keys; browser shortcuts are taken from it.
        let claims = fake.views.lock()[&1].spec.keys.clone().unwrap();
        assert!(claims(&key("t", true, false, false)) && claims(&key("Tab", true, true, false)) && claims(&key("F5", false, false, false)));
        assert!(!claims(&key("c", true, false, false)) && !claims(&key("a", false, false, false)));
        // Ctrl+T: a new tab after it; Ctrl+Shift+Tab: back to the first; Ctrl+L: the address bar.
        fake.fire(1, ViewEvent::Key { input: key("t", true, false, false) });
        wait_for(|| b.snapshot().tabs.len() == 2).await;
        let first = b.snapshot().tabs[0].id;
        assert_ne!(b.snapshot().active_tab, Some(first));
        fake.fire(2, ViewEvent::Key { input: key("Tab", true, true, false) });
        wait_for(|| b.snapshot().active_tab == Some(first)).await;
        fake.fire(1, ViewEvent::Key { input: key("l", true, false, false) });
        wait_for(|| b.snapshot().focus_address == Some(1)).await;
        assert!(fake.log().iter().any(|c| c == "focus host"));
        // F5 reloads the page; Ctrl+W closes its tab.
        fake.fire(1, ViewEvent::Key { input: key("F5", false, false, false) });
        wait_for(|| fake.log().iter().any(|c| c.contains("Page.reload"))).await;
        fake.fire(1, ViewEvent::Key { input: key("w", true, false, false) });
        wait_for(|| b.snapshot().tabs.len() == 1).await;
        assert_ne!(b.snapshot().tabs[0].id, first);
    }

    #[tokio::test]
    async fn nav_uses_history_and_clear_needs_confirmation() {
        let (s, r, fake) = setup();
        r.dispatch(&s, "web:go", true, json!({ "input": "https://a.com" })).await;
        fake.cdp_answers.lock().insert("Page.getNavigationHistory".into(), json!({ "currentIndex": 1, "entries": [{ "id": 7 }, { "id": 8 }] }));
        r.dispatch(&s, "web:nav", true, json!({ "action": "back" })).await;
        assert!(fake.log().iter().any(|c| c.contains("Page.navigateToHistoryEntry") && c.contains("7")));
        // NoShell confirm answers no: nothing is cleared.
        let v = r.dispatch(&s, "web:clear", true, json!({})).await;
        assert_eq!(v["ok"], true);
        assert!(!fake.log().iter().any(|c| c.starts_with("clear")));
        s.set_shell(Arc::new(YesShell));
        let v = r.dispatch(&s, "web:clear", true, json!({})).await;
        assert_eq!(v["data"]["notice"], "Browsing data cleared.");
        assert!(fake.log().contains(&"clear Browser".to_string()));
        assert_eq!(v["data"]["tabs"].as_array().unwrap().len(), 0);
    }

    #[tokio::test]
    async fn without_a_window_tabs_fail_cleanly() {
        let s = Services::for_tests();
        let mut r = Router::new();
        register(&mut r);
        let v = r.dispatch(&s, "web:go", true, json!({ "input": "a.com" })).await;
        assert_eq!(v["code"], "NOT_FOUND");
        let _ = FakeViews::new();
    }
}
