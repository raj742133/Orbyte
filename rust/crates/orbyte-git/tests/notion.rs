//! Ports of tests/unit/notion.test.ts and tests/integration/notion-add.test.ts against a fake Notion server.
//! No network, no real token, no real Notion workspace.
mod common;
use common::*;
use orbyte_core::{ErrorCode, Services};
use orbyte_git::http::{set_http, HttpRequest, HttpResponse};
use orbyte_git::notion::{self, normalize_title, NotionTodo, MAX_NOTION_PAGES};
use parking_lot::Mutex;
use serde_json::{json, Map, Value};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

const TOKEN: &str = "secret_Ab1Ab1Ab1Ab1Ab1Ab1Ab1Ab1Ab1Ab1";
const HEX: &str = "0123456789abcdef0123456789abcdef";
const DB: &str = "01234567-89ab-cdef-0123-456789abcdef";
const VIEW: &str = "fedcba9876543210fedcba9876543210";

#[derive(Clone)]
struct FakePage {
    id: String,
    title: Option<String>,
    done: bool,
    archived: bool,
}

type Intercept = Box<dyn Fn(&HttpRequest, usize) -> Option<Result<HttpResponse, String>> + Send + Sync>;

struct Server {
    pages: Vec<FakePage>,
    next: u32,
    page_size: usize,
    properties: Vec<(String, String)>,
    db_title: String,
    intercept: Option<Intercept>,
}

fn page_id(n: u32) -> String {
    format!("{n:032x}")
}

impl Server {
    fn add(&mut self, title: Option<&str>, done: bool, archived: bool) {
        let id = page_id(self.next);
        self.next += 1;
        self.pages.push(FakePage { id, title: title.map(String::from), done, archived });
    }
    fn title_prop(&self) -> String {
        self.properties.iter().find(|(_, t)| t == "title").unwrap().0.clone()
    }
    fn box_prop(&self) -> String {
        self.properties.iter().find(|(_, t)| t == "checkbox").map(|p| p.0.clone()).unwrap_or_else(|| "Done".into())
    }
    fn page_json(&self, p: &FakePage) -> Value {
        let mut props = Map::new();
        props.insert(self.title_prop(), json!({ "id": "title", "type": "title", "title": p.title.as_ref().map(|t| json!([{ "type": "text", "plain_text": t }])).unwrap_or(json!([])) }));
        props.insert(self.box_prop(), json!({ "id": "b", "type": "checkbox", "checkbox": p.done }));
        json!({ "object": "page", "id": p.id, "archived": p.archived, "properties": props })
    }
    fn handle(&mut self, req: &HttpRequest) -> Result<HttpResponse, String> {
        if req.get_header("Authorization") != Some(&format!("Bearer {TOKEN}")) {
            return reply(401, json!({ "object": "error", "code": "unauthorized", "message": "API token is invalid." }));
        }
        let path = req.url.split('?').next().unwrap().trim_start_matches("https://api.notion.com/v1").to_string();
        let body = body_json(req);
        match (req.method.as_str(), path.as_str()) {
            ("GET", "/users/me") => reply(200, json!({ "object": "user", "id": "u1", "name": "Integration", "type": "bot", "bot": { "workspace_name": "Acme" } })),
            ("GET", p) if p == format!("/databases/{DB}") => {
                let props: Map<String, Value> = self.properties.iter().map(|(n, t)| (n.clone(), json!({ "type": t }))).collect();
                reply(200, json!({ "object": "database", "id": DB, "title": [{ "plain_text": self.db_title }], "properties": props }))
            }
            ("POST", p) if p == format!("/databases/{DB}/query") => {
                let start: usize = body["start_cursor"].as_str().map(|s| s.parse().unwrap()).unwrap_or(0);
                let size = (body["page_size"].as_u64().unwrap_or(100) as usize).min(self.page_size);
                let results: Vec<Value> = self.pages.iter().skip(start).take(size).map(|p| self.page_json(p)).collect();
                let more = start + size < self.pages.len();
                reply(200, json!({ "object": "list", "results": results, "has_more": more, "next_cursor": if more { json!((start + size).to_string()) } else { Value::Null } }))
            }
            ("POST", "/pages") => {
                let props = &body["properties"];
                let title = props[self.title_prop()]["title"][0]["text"]["content"].as_str().unwrap().to_string();
                let done = props[self.box_prop()]["checkbox"].as_bool().unwrap();
                self.add(Some(&title), done, false);
                let p = self.pages.last().unwrap().clone();
                reply(200, self.page_json(&p))
            }
            ("PATCH", p) if p.starts_with("/pages/") => {
                let id = &p["/pages/".len()..];
                let bp = self.box_prop();
                let Some(pg) = self.pages.iter_mut().find(|x| x.id == id) else { return reply(404, json!({ "message": "not found" })) };
                pg.done = body["properties"][bp]["checkbox"].as_bool().unwrap();
                let pg = pg.clone();
                reply(200, self.page_json(&pg))
            }
            _ => reply(404, json!({ "message": format!("unexpected {} {path}", req.method) })),
        }
    }
}

struct T {
    _dir: tempfile::TempDir,
    root: std::path::PathBuf,
    s: Arc<Services>,
    http: Arc<FakeHttp>,
    srv: Arc<Mutex<Server>>,
}

impl T {
    fn ws(&self) -> Option<&Path> {
        Some(&self.root)
    }
    fn link_file(&self) -> std::path::PathBuf {
        self.root.join(".orbyte").join("notion.json")
    }
    fn set_intercept(&self, f: impl Fn(&HttpRequest, usize) -> Option<Result<HttpResponse, String>> + Send + Sync + 'static) {
        self.srv.lock().intercept = Some(Box::new(f));
    }
    fn clear_intercept(&self) {
        self.srv.lock().intercept = None;
    }
    fn calls(&self) -> Vec<HttpRequest> {
        self.http.calls.lock().clone()
    }
    fn titles(&self) -> Vec<(Option<String>, bool)> {
        self.srv.lock().pages.iter().map(|p| (p.title.clone(), p.done)).collect()
    }
}

fn server(pages: &[(Option<&str>, bool, bool)]) -> Server {
    let mut s = Server { pages: vec![], next: 1, page_size: 100, properties: vec![("Name".into(), "title".into()), ("Done".into(), "checkbox".into())], db_title: "Project tasks".into(), intercept: None };
    for (t, d, a) in pages {
        s.add(*t, *d, *a);
    }
    s
}

fn setup(srv: Server) -> T {
    let dir = temp();
    let s = Services::for_tests();
    notion::set_pace(&s, Duration::ZERO);
    let srv = Arc::new(Mutex::new(srv));
    let s2 = srv.clone();
    let http = FakeHttp::new(move |req, n| {
        let mut g = s2.lock();
        if let Some(i) = &g.intercept {
            if let Some(r) = i(req, n) {
                return r;
            }
        }
        g.handle(req)
    });
    set_http(&s, http.clone());
    T { root: dir.path().to_path_buf(), _dir: dir, s, http, srv }
}

async fn ready(srv: Server) -> T {
    let t = setup(srv);
    notion::connect(&t.s, TOKEN).await.unwrap();
    notion::link(&t.s, t.ws(), &format!("https://www.notion.so/Tasks-{HEX}?v={VIEW}")).await.unwrap();
    t
}

fn todos(a: &[(&str, bool)]) -> Vec<NotionTodo> {
    a.iter().map(|(t, d)| NotionTodo { title: t.to_string(), done: *d }).collect()
}

fn to_v<S: serde::Serialize>(v: &S) -> Value {
    serde_json::to_value(v).unwrap()
}

// ---------------------------------------------------------------- connect / status

#[tokio::test]
async fn connect_checks_token_and_reports_only_the_workspace_name() {
    let t = setup(server(&[]));
    let res = notion::connect(&t.s, TOKEN).await.unwrap();
    assert_eq!(to_v(&res), json!({ "connected": true, "name": "Acme" }));
    let c = t.calls();
    assert_eq!(c.len(), 1);
    assert_eq!((c[0].method.as_str(), c[0].url.as_str()), ("GET", "https://api.notion.com/v1/users/me"));
    assert_eq!(c[0].get_header("Notion-Version"), Some("2022-06-28"));
    assert_eq!(t.s.secrets.get(notion::TOKEN_SECRET).unwrap().as_deref(), Some(TOKEN));
    assert_eq!(to_v(&notion::status(&t.s, None)), json!({ "connected": true, "name": "Acme" }));
    assert!(!to_v(&notion::status(&t.s, t.ws())).to_string().contains(TOKEN));
}

#[tokio::test]
async fn rejects_401_and_stores_nothing_and_refuses_twice() {
    let t = setup(server(&[]));
    let e = notion::connect(&t.s, "secret_wrongwrongwrongwrongwrong").await.unwrap_err();
    assert_eq!(e.code, ErrorCode::PermissionDenied);
    assert!(e.message.contains("401"));
    assert!(t.s.secrets.get(notion::TOKEN_SECRET).unwrap().is_none());
    assert_eq!(to_v(&notion::status(&t.s, None)), json!({ "connected": false }));
    notion::connect(&t.s, TOKEN).await.unwrap();
    assert_eq!(notion::connect(&t.s, TOKEN).await.unwrap_err().code, ErrorCode::Conflict);
    assert_eq!(to_v(&notion::disconnect(&t.s).unwrap()), json!({ "connected": false }));
    assert!(t.s.secrets.get(notion::TOKEN_SECRET).unwrap().is_none());
}

// ---------------------------------------------------------------- link / unlink

#[tokio::test]
async fn links_by_url_and_saves_the_link_file() {
    let mut srv = server(&[]);
    srv.db_title = "Sprint board".into();
    let t = setup(srv);
    notion::connect(&t.s, TOKEN).await.unwrap();
    let res = notion::link(&t.s, t.ws(), &format!("https://www.notion.so/Tasks-{HEX}?v={VIEW}")).await.unwrap();
    assert_eq!(to_v(&res), json!({ "connected": true, "name": "Acme", "linked": { "databaseTitle": "Sprint board" } }));
    assert_eq!(t.calls().last().unwrap().url, format!("https://api.notion.com/v1/databases/{DB}"));
    let text = std::fs::read_to_string(t.link_file()).unwrap();
    assert_eq!(serde_json::from_str::<Value>(&text).unwrap(), json!({ "version": 1, "databaseId": DB, "databaseTitle": "Sprint board", "titleProperty": "Name", "checkboxProperty": "Done" }));
    assert!(!text.contains(TOKEN));
    // relinking by the bare id replaces the file
    t.srv.lock().db_title = "Renamed".into();
    notion::link(&t.s, t.ws(), DB).await.unwrap();
    assert!(std::fs::read_to_string(t.link_file()).unwrap().contains("Renamed"));
}

#[tokio::test]
async fn link_refusals() {
    let t = setup(server(&[]));
    assert_eq!(notion::link(&t.s, t.ws(), HEX).await.unwrap_err().code, ErrorCode::PermissionDenied);
    notion::connect(&t.s, TOKEN).await.unwrap();
    let before = t.calls().len();
    assert_eq!(notion::link(&t.s, t.ws(), "https://evil.example/whatever").await.unwrap_err().code, ErrorCode::Validation);
    assert_eq!(t.calls().len(), before);
    assert!(!t.link_file().exists());
    assert_eq!(notion::link(&t.s, None, HEX).await.unwrap_err().code, ErrorCode::NoWorkspace);
    let e = notion::link(&t.s, t.ws(), &"f".repeat(32)).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::NotFound);
    assert!(e.message.contains("Connections"));
    t.srv.lock().properties = vec![("Name".into(), "title".into()), ("Status".into(), "select".into())];
    let e = notion::link(&t.s, t.ws(), HEX).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::Validation);
    assert!(e.message.to_lowercase().contains("add a checkbox"));
    assert!(!t.link_file().exists());
}

#[tokio::test]
async fn unlink_is_safe_to_repeat_and_links_are_per_root() {
    let t = ready(server(&[])).await;
    assert!(t.link_file().exists());
    assert_eq!(to_v(&notion::unlink(&t.s, t.ws()).unwrap()), json!({ "connected": true, "name": "Acme" }));
    assert!(!t.link_file().exists());
    assert_eq!(to_v(&notion::unlink(&t.s, t.ws()).unwrap()), json!({ "connected": true, "name": "Acme" }));
    assert_eq!(notion::sync(&t.s, t.ws(), &todos(&[("x", false)])).await.unwrap_err().code, ErrorCode::NotFound);
    let other = temp();
    assert!(notion::status(&t.s, Some(other.path())).linked.is_none());
}

// ---------------------------------------------------------------- sync merge

#[tokio::test]
async fn creates_local_only_items() {
    let t = ready(server(&[])).await;
    let r = notion::sync(&t.s, t.ws(), &todos(&[("Write docs", false), ("Ship it", true)])).await.unwrap();
    assert_eq!(to_v(&r), json!({ "todos": [{ "title": "Write docs", "done": false }, { "title": "Ship it", "done": true }], "created": 2, "updated": 0, "pulled": 0, "skipped": 0 }));
    assert_eq!(t.titles(), vec![(Some("Write docs".into()), false), (Some("Ship it".into()), true)]);
    let post = t.calls().into_iter().find(|c| c.method == "POST" && c.url.ends_with("/pages")).unwrap();
    assert_eq!(body_json(&post), json!({ "parent": { "database_id": DB }, "properties": { "Name": { "title": [{ "text": { "content": "Write docs" } }] }, "Done": { "checkbox": false } } }));
}

#[tokio::test]
async fn returns_notion_only_items_after_local_ones() {
    let t = ready(server(&[(Some("From Notion"), false, false), (Some("Done there"), true, false)])).await;
    let r = notion::sync(&t.s, t.ws(), &todos(&[("Local one", false)])).await.unwrap();
    assert_eq!(r.todos, todos(&[("Local one", false), ("From Notion", false), ("Done there", true)]));
    assert_eq!((r.created, r.updated, r.pulled, r.skipped), (1, 0, 2, 0));
}

#[tokio::test]
async fn done_wins_on_either_side() {
    let t = ready(server(&[(Some("Pay rent"), false, false)])).await;
    let r = notion::sync(&t.s, t.ws(), &todos(&[("Pay rent", true)])).await.unwrap();
    assert_eq!((r.created, r.updated), (0, 1));
    let patch = t.calls().into_iter().find(|c| c.method == "PATCH").unwrap();
    assert_eq!(patch.url, format!("https://api.notion.com/v1/pages/{}", page_id(1)));
    assert_eq!(body_json(&patch), json!({ "properties": { "Done": { "checkbox": true } } }));

    let t = ready(server(&[(Some("Pay rent"), true, false)])).await;
    let r = notion::sync(&t.s, t.ws(), &todos(&[("Pay rent", false)])).await.unwrap();
    assert_eq!(r.todos, todos(&[("Pay rent", true)]));
    assert!(!t.calls().iter().any(|c| c.method == "PATCH" || c.url.ends_with("/pages")));
}

#[tokio::test]
async fn never_undoes_or_deletes() {
    let t = ready(server(&[(Some("Only in Notion"), false, false), (Some("Both"), true, false)])).await;
    let r = notion::sync(&t.s, t.ws(), &todos(&[("Both", false), ("Only local", false)])).await.unwrap();
    assert_eq!(r.todos.iter().map(|x| x.title.as_str()).collect::<Vec<_>>(), vec!["Both", "Only local", "Only in Notion"]);
    assert!(r.todos[0].done);
    assert!(!t.calls().iter().any(|c| c.method == "DELETE"));
    let again = notion::sync(&t.s, t.ws(), &todos(&[("Only local", false)])).await.unwrap();
    assert_eq!(again.todos.iter().map(|x| x.title.as_str()).collect::<Vec<_>>(), vec!["Only local", "Only in Notion", "Both"]);
    assert!(again.todos.last().unwrap().done);
}

#[tokio::test]
async fn matches_titles_ignoring_case_and_whitespace_and_duplicates() {
    let t = ready(server(&[(Some("buy milk"), false, false)])).await;
    let r = notion::sync(&t.s, t.ws(), &todos(&[("  Buy   Milk  ", true)])).await.unwrap();
    assert_eq!((r.created, r.updated, r.pulled), (0, 1, 0));
    assert_eq!(r.todos, todos(&[("  Buy   Milk  ", true)]));

    let t = ready(server(&[(Some("Dup"), false, false), (Some("dup"), true, false), (Some("Alone dup"), false, false), (Some("ALONE DUP"), false, false)])).await;
    let r = notion::sync(&t.s, t.ws(), &todos(&[("Dup", false), ("Fresh", false), ("fresh", true), ("Fresh", false)])).await.unwrap();
    assert_eq!(r.todos, todos(&[("Dup", true), ("Fresh", true), ("fresh", true), ("Fresh", true), ("Alone dup", false)]));
    assert_eq!((r.created, r.updated, r.pulled), (1, 1, 1));
    assert_eq!(t.titles().iter().filter(|(x, _)| normalize_title(x.as_deref().unwrap_or("")) == "fresh").count(), 1);
}

#[tokio::test]
async fn reads_every_page_and_ignores_archived_and_untitled() {
    let pages: Vec<(String, bool)> = (0..5).map(|i| (format!("Item {i}"), i == 3)).collect();
    let refs: Vec<(Option<&str>, bool, bool)> = pages.iter().map(|(t, d)| (Some(t.as_str()), *d, false)).collect();
    let mut srv = server(&refs);
    srv.page_size = 2;
    let t = ready(srv).await;
    let r = notion::sync(&t.s, t.ws(), &todos(&[("Local", false)])).await.unwrap();
    assert_eq!(r.todos.iter().map(|x| x.title.as_str()).collect::<Vec<_>>(), vec!["Local", "Item 0", "Item 1", "Item 2", "Item 3", "Item 4"]);
    let q: Vec<Value> = t.calls().iter().filter(|c| c.url.ends_with("/query")).map(|c| body_json(c)["start_cursor"].clone()).collect();
    assert_eq!(q, vec![Value::Null, json!("2"), json!("4")]);

    let t = ready(server(&[(Some("Gone"), false, true), (None, false, false), (Some("   "), false, false), (Some("Live"), false, false)])).await;
    let r = notion::sync(&t.s, t.ws(), &[]).await.unwrap();
    assert_eq!(r.todos, todos(&[("Live", false)]));
}

#[tokio::test]
async fn stops_at_429_and_rerun_finishes_without_duplicates() {
    let t = ready(server(&[])).await;
    t.set_intercept(|_, n| (n == 5).then(|| reply_raw(429, &json!({ "message": "slow down" }).to_string(), &[("Retry-After", "7")])));
    let all = todos(&[("A", false), ("B", false), ("C", false), ("D", false)]);
    let e = notion::sync(&t.s, t.ws(), &all).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::Busy);
    assert!(e.message.contains("7 seconds") && e.message.contains("Sync again"));
    assert_eq!(t.calls().last().unwrap().method, "POST");
    assert!(t.srv.lock().pages.len() < 4);
    t.clear_intercept();
    notion::sync(&t.s, t.ws(), &all).await.unwrap();
    let mut titles: Vec<String> = t.titles().into_iter().map(|x| x.0.unwrap()).collect();
    titles.sort();
    assert_eq!(titles, vec!["A", "B", "C", "D"]);

    let t = ready(server(&[(Some("x"), false, false)])).await;
    t.set_intercept(|r, _| r.url.ends_with("/query").then(|| reply(429, json!({}))));
    let e = notion::sync(&t.s, t.ws(), &todos(&[("x", false)])).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::Busy);
    assert!(e.message.contains("a few seconds"));
}

#[tokio::test]
async fn keeps_the_list_within_500() {
    let mine: Vec<NotionTodo> = (0..498).map(|i| NotionTodo { title: format!("T{i}"), done: false }).collect();
    let t = ready(server(&["N1", "N2", "N3", "N4", "N5"].map(|x| (Some(x), false, false)))).await;
    let r = notion::sync(&t.s, t.ws(), &mine).await.unwrap();
    assert_eq!(r.todos.len(), 500);
    assert_eq!((r.created, r.updated, r.pulled, r.skipped), (498, 0, 2, 3));
    assert_eq!(r.todos[498..].iter().map(|x| x.title.as_str()).collect::<Vec<_>>(), vec!["N1", "N2"]);
}

#[tokio::test]
async fn refuses_too_many_pages() {
    let names: Vec<String> = (0..=MAX_NOTION_PAGES).map(|i| format!("P{i}")).collect();
    let t = ready(server(&names.iter().map(|n| (Some(n.as_str()), false, false)).collect::<Vec<_>>())).await;
    assert_eq!(notion::sync(&t.s, t.ws(), &todos(&[("x", false)])).await.unwrap_err().code, ErrorCode::TooLarge);
    assert!(!t.calls().iter().any(|c| c.url.ends_with("/pages")));
}

#[tokio::test]
async fn clamps_long_titles_and_explains_renamed_columns() {
    let long = "y".repeat(400);
    let t = ready(server(&[(Some(&long), false, false)])).await;
    let r = notion::sync(&t.s, t.ws(), &todos(&[(&"x".repeat(300), false)])).await.unwrap();
    assert_eq!(r.todos.last().unwrap().title.len(), 300);
    let post = t.calls().into_iter().find(|c| c.url.ends_with("/pages") && c.method == "POST").unwrap();
    assert_eq!(body_json(&post)["properties"]["Name"]["title"][0]["text"]["content"].as_str().unwrap().len(), 300);

    let t = ready(server(&[(Some("a"), false, false)])).await;
    t.srv.lock().properties = vec![("Task".into(), "title".into()), ("Finished".into(), "checkbox".into())];
    let e = notion::sync(&t.s, t.ws(), &todos(&[("a", false)])).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::Validation);
    assert!(e.message.contains("Unlink and link"));
}

#[tokio::test]
async fn needs_connection_and_refuses_concurrent_sync() {
    let t = ready(server(&[])).await;
    notion::set_pace(&t.s, Duration::from_millis(20)); // a write gap, so the second call runs while the first is busy
    let one = todos(&[("one", false)]);
    let (a, b) = tokio::join!(notion::sync(&t.s, t.ws(), &one), notion::sync(&t.s, t.ws(), &one));
    assert!(a.is_ok());
    assert_eq!(b.unwrap_err().code, ErrorCode::Busy);
    notion::disconnect(&t.s).unwrap();
    assert_eq!(notion::sync(&t.s, t.ws(), &todos(&[("one", false)])).await.unwrap_err().code, ErrorCode::PermissionDenied);
    assert_eq!(notion::sync(&t.s, None, &todos(&[("one", false)])).await.unwrap_err().code, ErrorCode::NoWorkspace);
}

#[tokio::test(start_paused = true)]
async fn spaces_write_requests() {
    let t = ready(server(&[])).await;
    notion::set_pace(&t.s, Duration::from_millis(50));
    let start = tokio::time::Instant::now();
    notion::sync(&t.s, t.ws(), &todos(&[("a", false), ("b", false), ("c", false)])).await.unwrap();
    assert_eq!(tokio::time::Instant::now() - start, Duration::from_millis(150));
}

// ---------------------------------------------------------------- network-layer safety

#[tokio::test]
async fn token_never_leaks_and_only_api_notion_com_is_contacted() {
    let t = setup(server(&[(Some("n1"), false, false)]));
    let mut seen: Vec<String> = vec![];
    let grab = |r: Result<Value, orbyte_core::AppError>, seen: &mut Vec<String>| seen.push(match r {
        Ok(v) => v.to_string(),
        Err(e) => format!("{:?} {}", e.code, e.message),
    });
    grab(notion::connect(&t.s, TOKEN).await.map(|v| to_v(&v)), &mut seen);
    grab(notion::link(&t.s, t.ws(), HEX).await.map(|v| to_v(&v)), &mut seen);
    grab(notion::sync(&t.s, t.ws(), &todos(&[("a", false), ("n1", true)])).await.map(|v| to_v(&v)), &mut seen);
    for status in [400u16, 401, 403, 404, 409, 422, 429, 500, 502] {
        t.set_intercept(move |_, _| Some(reply(status, json!({ "object": "error", "message": format!("bad request for Bearer {TOKEN} / {TOKEN}") }))));
        grab(notion::sync(&t.s, t.ws(), &todos(&[("a", false)])).await.map(|v| to_v(&v)), &mut seen);
        grab(notion::link(&t.s, t.ws(), HEX).await.map(|v| to_v(&v)), &mut seen);
    }
    t.set_intercept(|_, _| Some(Err(format!("socket closed while sending Bearer {TOKEN}"))));
    grab(notion::sync(&t.s, t.ws(), &todos(&[("a", false)])).await.map(|v| to_v(&v)), &mut seen);
    t.clear_intercept();
    grab(notion::unlink(&t.s, t.ws()).map(|v| to_v(&v)), &mut seen);
    assert!(seen.len() > 20);
    for s in &seen {
        assert!(!s.contains(TOKEN), "{s}");
    }
    let calls = t.calls();
    assert!(calls.len() > 10);
    for c in calls {
        assert!(c.url.starts_with("https://api.notion.com/v1/"));
        assert!(!c.url.contains(TOKEN));
        assert!(!c.body.clone().unwrap_or_default().contains(TOKEN));
        assert!(!c.follow_redirects);
        assert_eq!(c.get_header("Notion-Version"), Some("2022-06-28"));
    }
}

#[tokio::test]
async fn hostile_page_id_cannot_steer_requests() {
    let t = ready(server(&[])).await;
    t.set_intercept(|r, _| {
        r.url.ends_with("/query").then(|| {
            reply(200, json!({ "object": "list", "has_more": false, "results": [{ "object": "page", "id": "../../../evil.example/x", "properties": { "Name": { "type": "title", "title": [{ "plain_text": "x" }] }, "Done": { "type": "checkbox", "checkbox": false } } }] }))
        })
    });
    let before = t.calls().len();
    let e = notion::sync(&t.s, t.ws(), &todos(&[("x", true)])).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::Internal);
    assert!(e.message.contains("unexpected response"));
    assert_eq!(t.calls().len(), before + 1);
}

#[tokio::test]
async fn rejects_unexpected_replies() {
    type I = fn(&HttpRequest) -> Option<Result<HttpResponse, String>>;
    let cases: Vec<(&str, I)> = vec![
        ("connect", |r| r.url.ends_with("/users/me").then(|| reply(200, json!({ "object": "list" })))),
        ("connect", |r| r.url.ends_with("/users/me").then(|| reply(200, json!({ "object": "user", "id": "u", "name": 42 })))),
        ("connect", |r| r.url.ends_with("/users/me").then(|| reply_raw(200, "<html>gateway</html>", &[]))),
        ("link", |r| (r.method == "GET" && r.url.contains("/databases/")).then(|| reply(200, json!({ "object": "database", "id": DB })))),
        ("link", |r| (r.method == "GET" && r.url.contains("/databases/")).then(|| reply(200, json!({ "object": "database", "id": DB, "properties": { "Name": {} } })))),
        ("sync", |r| r.url.ends_with("/query").then(|| reply(200, json!({ "object": "list", "results": "nope", "has_more": false })))),
        ("sync", |r| r.url.ends_with("/query").then(|| reply(200, json!({ "object": "list", "results": [] })))),
        ("sync", |r| r.url.ends_with("/query").then(|| reply(200, json!({ "object": "list", "has_more": false, "results": [{ "object": "page", "id": page_id(1), "properties": 5 }] })))),
        ("sync", |r| (r.method == "POST" && r.url.ends_with("/pages")).then(|| reply(200, json!({ "object": "page" })))),
        ("sync", |r| r.url.ends_with("/query").then(|| reply(200, json!({ "object": "list", "results": [], "has_more": true, "next_cursor": null })))),
    ];
    for (i, (flow, f)) in cases.into_iter().enumerate() {
        let t = if flow == "connect" { setup(server(&[])) } else { ready(server(&[])).await };
        t.set_intercept(move |r, _| f(r));
        let e = match flow {
            "connect" => notion::connect(&t.s, TOKEN).await.map(|_| ()),
            "link" => notion::link(&t.s, t.ws(), HEX).await.map(|_| ()),
            _ => notion::sync(&t.s, t.ws(), &todos(&[("x", false)])).await.map(|_| ()),
        }
        .unwrap_err();
        assert_eq!(e.code, ErrorCode::Internal, "case {i}");
        assert!(e.message.contains("unexpected"), "case {i}: {}", e.message);
        if flow == "connect" {
            assert!(t.s.secrets.get(notion::TOKEN_SECRET).unwrap().is_none());
        }
    }
}

#[tokio::test]
async fn wrong_checkbox_type_oversized_and_status_mapping() {
    let t = ready(server(&[])).await;
    t.set_intercept(|r, _| {
        r.url.ends_with("/query").then(|| reply(200, json!({ "object": "list", "has_more": false, "results": [{ "object": "page", "id": page_id(1), "properties": { "Name": { "type": "title", "title": [{ "plain_text": "x" }] }, "Done": { "type": "select", "select": null } } }] })))
    });
    assert_eq!(notion::sync(&t.s, t.ws(), &todos(&[("x", false)])).await.unwrap_err().code, ErrorCode::Validation);

    let t = setup(server(&[]));
    t.set_intercept(|_, _| Some(reply_raw(200, "{}", &[("Content-Length", &(50 * 1024 * 1024).to_string())])));
    assert_eq!(notion::connect(&t.s, TOKEN).await.unwrap_err().code, ErrorCode::TooLarge);
    t.set_intercept(|_, _| Some(reply_raw(200, &" ".repeat(5 * 1024 * 1024), &[])));
    assert_eq!(notion::connect(&t.s, TOKEN).await.unwrap_err().code, ErrorCode::TooLarge);

    for (status, code, text) in [(403u16, ErrorCode::PermissionDenied, "403"), (404, ErrorCode::NotFound, "404"), (409, ErrorCode::Conflict, "409"), (429, ErrorCode::Busy, "rate-limiting"), (400, ErrorCode::Validation, "rejected"), (500, ErrorCode::Internal, "500")] {
        let t = ready(server(&[(Some("x"), false, false)])).await;
        t.set_intercept(move |r, _| r.url.ends_with("/query").then(|| reply(status, json!({ "message": "nope" }))));
        let e = notion::sync(&t.s, t.ws(), &todos(&[("x", false)])).await.unwrap_err();
        assert_eq!(e.code, code);
        assert!(e.message.contains(text), "{}", e.message);
    }

    let t = setup(server(&[]));
    t.set_intercept(|_, _| Some(Err("ECONNRESET to 10.0.0.1".into())));
    let e = notion::connect(&t.s, TOKEN).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::Internal);
    assert!(e.message.contains("Could not reach Notion") && !e.message.contains("10.0.0.1"));
}

// ---------------------------------------------------------------- Today tab and notion:add

fn with_date(pages: &[(Option<&str>, bool, bool)], date_col: &str) -> Server {
    let mut s = server(pages);
    s.properties.push((date_col.into(), "date".into()));
    s
}

#[tokio::test]
async fn today_filters_by_date_or_open_items_and_ticks() {
    let t = ready(with_date(&[(Some("Write report"), false, false), (Some("Ship it"), true, false)], "Due")).await;
    let r = notion::today(&t.s, t.ws(), "2026-12-07").await.unwrap();
    assert_eq!(r.date_column.as_deref(), Some("Due"));
    let q = t.calls().into_iter().filter(|c| c.url.ends_with("/query")).last().unwrap();
    assert_eq!(body_json(&q)["filter"], json!({ "property": "Due", "date": { "equals": "2026-12-07" } }));
    notion::set_done(&t.s, t.ws(), &r.items[0].id, true).await.unwrap();
    assert!(t.srv.lock().pages[0].done);

    let t = ready(server(&[(Some("A"), false, false)])).await;
    assert!(notion::today(&t.s, t.ws(), "2026-12-07").await.unwrap().date_column.is_none());
    let q = t.calls().into_iter().filter(|c| c.url.ends_with("/query")).last().unwrap();
    assert_eq!(body_json(&q)["filter"], json!({ "property": "Done", "checkbox": { "equals": false } }));
}

#[tokio::test]
async fn add_posts_one_item_with_optional_planner_date() {
    let t = ready(with_date(&[], "Due date")).await;
    let r = notion::add(&t.s, t.ws(), "  Call   the bank ", Some("2026-12-07")).await.unwrap();
    assert_eq!(to_v(&r), json!({ "added": true, "title": "Call the bank", "databaseTitle": "Project tasks", "dateColumn": "Due date" }));
    let post = t.calls().into_iter().filter(|c| c.method == "POST" && c.url.ends_with("/pages")).last().unwrap();
    assert_eq!(
        body_json(&post),
        json!({ "parent": { "database_id": DB }, "properties": { "Name": { "title": [{ "text": { "content": "Call the bank" } }] }, "Done": { "checkbox": false }, "Due date": { "date": { "start": "2026-12-07" } } } })
    );
    let r = notion::add(&t.s, t.ws(), "Plain", None).await.unwrap();
    assert_eq!(r.date_column, None);

    let t = ready(server(&[])).await;
    let e = notion::add(&t.s, t.ws(), "x", Some("2026-12-07")).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::Validation);
    assert!(e.message.contains("no date column"));
    assert_eq!(notion::add(&t.s, t.ws(), "x", Some("tomorrow")).await.unwrap_err().code, ErrorCode::Validation);
    assert_eq!(notion::add(&t.s, t.ws(), "   ", None).await.unwrap_err().code, ErrorCode::Validation);
    notion::unlink(&t.s, t.ws()).unwrap();
    assert_eq!(notion::add(&t.s, t.ws(), "x", None).await.unwrap_err().code, ErrorCode::NotFound);
    assert_eq!(notion::add(&t.s, None, "x", None).await.unwrap_err().code, ErrorCode::NoWorkspace);
}
