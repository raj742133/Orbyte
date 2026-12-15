//! Port of `src/main/notion/notion.ts`: optional, opt-in Notion sync for the per-project to-do list.
//!
//! Trust model: the integration token lives only in `services.secrets` ("notion") and is never returned over
//! IPC; every message that leaves this module is built from fixed text. The only host ever contacted is
//! https://api.notion.com/v1 (constant base, every id in a path validated first, redirects refused). Every response
//! is size-capped and shape-checked before any field is used. Nothing is ever deleted, on either side.
use crate::git::trunc;
use crate::http::{http, HttpRequest};
use once_cell::sync::Lazy;
use orbyte_core::{AppError, AppResult, Ctx, Empty, ErrorCode, Perm, Router, Services};
use parking_lot::Mutex;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

pub const NOTION_API: &str = "https://api.notion.com/v1";
pub const NOTION_VERSION: &str = "2022-06-28";
pub const LINK_PATH: &str = ".orbyte/notion.json";
pub const TOKEN_SECRET: &str = "notion"; // same provider id as the Electron app
pub const NAME_SECRET: &str = "notion-name";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
/// More pages than this in one database and sync refuses: it could no longer tell "only local" from "not read yet".
pub const MAX_NOTION_PAGES: usize = 500;
const MAX_QUERY_REQUESTS: usize = 20;
/// Notion allows about 3 requests a second on average.
const DEFAULT_PACE: Duration = Duration::from_millis(350);
pub const NOTION_MAX_TODOS: usize = 500;
pub const NOTION_MAX_TITLE: usize = 300;

// ---------------------------------------------------------------- pure helpers

/// Collapse whitespace, trim, cap.
pub fn clean(s: &str, max: usize) -> String {
    trunc(&s.split_whitespace().collect::<Vec<_>>().join(" "), max)
}

/// The merge key: trim, collapse whitespace, case-insensitive.
pub fn normalize_title(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

static UUID32: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^[0-9a-f]{32}$").unwrap());
static UUID36: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$").unwrap());
static LAST_HEX: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?:^|-)([0-9a-fA-F]{32})$").unwrap());
static NOTION_ID: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[0-9a-fA-F-]{32,36}$").unwrap());
static LINK_DB_ID: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$").unwrap());
static DATE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^\d{4}-\d{2}-\d{2}$").unwrap());
static PREFERRED_CHECKBOX: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)done|complete|status|finish").unwrap());
static PREFERRED_DATE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)date|due|day|when|today").unwrap());
const NOTION_HOSTS: [&str; 3] = ["notion.so", "notion.com", "notion.site"];

fn hyphenate(h: &str) -> String {
    format!("{}-{}-{}-{}-{}", &h[..8], &h[8..12], &h[12..16], &h[16..20], &h[20..]).to_lowercase()
}

/// Strict database reference parser: a bare 32-hex id (hyphens optional), or an https notion.so / notion.com /
/// notion.site URL whose last path segment ends in a 32-hex id. The `?v=` view id is ignored. Canonical lowercase id.
pub fn parse_database_id(input: &str) -> Option<String> {
    let s = input.trim();
    if UUID32.is_match(s) {
        return Some(hyphenate(s));
    }
    if UUID36.is_match(s) {
        return Some(s.to_lowercase());
    }
    let u = url::Url::parse(s).ok()?;
    if u.scheme() != "https" || !u.username().is_empty() || u.password().is_some() {
        return None;
    }
    let host = u.host_str()?.to_lowercase();
    if !NOTION_HOSTS.iter().any(|h| host == *h || host.ends_with(&format!(".{h}"))) {
        return None;
    }
    let last = u.path().split('/').filter(|x| !x.is_empty()).last().unwrap_or("");
    if UUID36.is_match(last) {
        return Some(last.to_lowercase());
    }
    LAST_HEX.captures(last).map(|m| hyphenate(&m[1]))
}

/// The database's title column and the checkbox column to sync (a name like Done/Complete/Status wins, else the first checkbox).
pub fn pick_columns(props: &[(String, String)]) -> AppResult<(String, String)> {
    let Some(title) = props.iter().find(|(_, t)| t == "title").map(|(n, _)| n.clone()) else {
        return Err(AppError::validation("That Notion database has no title column, so it cannot hold to-do items."));
    };
    let boxes: Vec<&String> = props.iter().filter(|(_, t)| t == "checkbox").map(|(n, _)| n).collect();
    let Some(checkbox) = boxes.iter().find(|n| PREFERRED_CHECKBOX.is_match(n)).or(boxes.first()).map(|s| s.to_string()) else {
        return Err(AppError::validation("That Notion database has no checkbox column. In Notion, add a Checkbox property (for example \"Done\") to the database, then link it again."));
    };
    Ok((title, checkbox))
}

/// The database's date column for the Today tab and planner items (one named like Date/Due/Day wins), or None.
pub fn pick_date_column(props: &[(String, String)]) -> Option<String> {
    let dates: Vec<&String> = props.iter().filter(|(_, t)| t == "date").map(|(n, _)| n).collect();
    dates.iter().find(|n| PREFERRED_DATE.is_match(n)).or(dates.first()).map(|s| s.to_string())
}

// ---------------------------------------------------------------- response checks (the Zod schemas)

fn unexpected(what: &str) -> AppError {
    AppError::new(ErrorCode::Internal, format!("Notion returned an unexpected response while {what}."))
}

fn is_nullish_str(v: Option<&Value>) -> bool {
    matches!(v, None | Some(Value::Null) | Some(Value::String(_)))
}

fn rich_text(v: &Value) -> Option<String> {
    let arr = v.as_array()?;
    let mut out = String::new();
    for t in arr {
        out.push_str(t.as_object()?.get("plain_text")?.as_str()?);
    }
    Some(out)
}

struct Me {
    name: String,
}

fn check_me(v: &Value) -> Option<Me> {
    let o = v.as_object()?;
    if o.get("object")?.as_str()? != "user" || !o.get("id")?.is_string() || !is_nullish_str(o.get("name")) {
        return None;
    }
    let ws = match o.get("bot") {
        None | Some(Value::Null) => None,
        Some(Value::Object(b)) => {
            if !is_nullish_str(b.get("workspace_name")) {
                return None;
            }
            b.get("workspace_name").and_then(Value::as_str).map(String::from)
        }
        Some(_) => return None,
    };
    let name = ws.or_else(|| o.get("name").and_then(Value::as_str).map(String::from)).unwrap_or_default();
    Some(Me { name })
}

struct Database {
    title: String,
    props: Vec<(String, String)>,
}

fn check_database(v: &Value) -> Option<Database> {
    let o = v.as_object()?;
    if o.get("object")?.as_str()? != "database" || !o.get("id")?.is_string() {
        return None;
    }
    let title = match o.get("title") {
        None => String::new(),
        Some(t) => rich_text(t)?,
    };
    let mut props = vec![];
    for (k, p) in o.get("properties")?.as_object()? {
        props.push((k.clone(), p.as_object()?.get("type")?.as_str()?.to_string()));
    }
    Some(Database { title, props })
}

struct Page {
    id: String,
    gone: bool,
    properties: Map<String, Value>,
}

fn opt_bool(o: &Map<String, Value>, k: &str) -> Option<Option<bool>> {
    match o.get(k) {
        None => Some(None),
        Some(Value::Bool(b)) => Some(Some(*b)),
        Some(_) => None,
    }
}

fn check_page(v: &Value) -> Option<Page> {
    let o = v.as_object()?;
    if o.get("object")?.as_str()? != "page" {
        return None;
    }
    let id = o.get("id")?.as_str()?;
    if !NOTION_ID.is_match(id) {
        return None;
    }
    let archived = opt_bool(o, "archived")?.unwrap_or(false);
    let in_trash = opt_bool(o, "in_trash")?.unwrap_or(false);
    Some(Page { id: id.to_string(), gone: archived || in_trash, properties: o.get("properties")?.as_object()?.clone() })
}

struct Query {
    results: Vec<Page>,
    has_more: bool,
    next_cursor: Option<String>,
}

fn check_query(v: &Value) -> Option<Query> {
    let o = v.as_object()?;
    if o.get("object")?.as_str()? != "list" {
        return None;
    }
    let arr = o.get("results")?.as_array()?;
    if arr.len() > 100 {
        return None;
    }
    let results = arr.iter().map(check_page).collect::<Option<Vec<_>>>()?;
    let has_more = o.get("has_more")?.as_bool()?;
    if !is_nullish_str(o.get("next_cursor")) {
        return None;
    }
    Some(Query { results, has_more, next_cursor: o.get("next_cursor").and_then(Value::as_str).map(String::from) })
}

fn check_written(v: &Value) -> Option<()> {
    let o = v.as_object()?;
    (o.get("object")?.as_str()? == "page" && NOTION_ID.is_match(o.get("id")?.as_str()?)).then_some(())
}

// ---------------------------------------------------------------- link file

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct LinkFile {
    pub version: u32,
    pub database_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database_title: Option<String>,
    pub title_property: String,
    pub checkbox_property: String,
}

impl LinkFile {
    fn valid(&self) -> bool {
        let len = |s: &str| s.encode_utf16().count();
        self.version == 1
            && LINK_DB_ID.is_match(&self.database_id)
            && self.database_title.as_ref().is_none_or(|t| len(t) <= 300)
            && (1..=300).contains(&len(&self.title_property))
            && (1..=300).contains(&len(&self.checkbox_property))
    }
}

fn is_link(p: &Path) -> bool {
    std::fs::symlink_metadata(p).map(|m| m.file_type().is_symlink()).unwrap_or(false)
}

fn read_link(root: &Path) -> Option<LinkFile> {
    let dir = root.join(".orbyte");
    let file = dir.join("notion.json");
    if is_link(&dir) {
        return None;
    }
    let m = std::fs::symlink_metadata(&file).ok()?;
    if !m.file_type().is_file() || m.len() > 1024 * 1024 {
        return None;
    }
    let l: LinkFile = serde_json::from_str(&std::fs::read_to_string(&file).ok()?).ok()?;
    l.valid().then_some(l)
}

fn write_link(root: &Path, link: &LinkFile) -> AppResult<()> {
    let dir = root.join(".orbyte");
    match std::fs::symlink_metadata(&dir) {
        Ok(m) if m.file_type().is_symlink() => return Err(AppError::path_rejected("The .orbyte folder cannot be a link")),
        Ok(m) if !m.is_dir() => return Err(AppError::path_rejected("Path rejected: .orbyte is not a folder")),
        Ok(_) => {}
        Err(_) => std::fs::create_dir(&dir)?,
    }
    let file = dir.join("notion.json");
    if let Ok(m) = std::fs::symlink_metadata(&file) {
        if !m.file_type().is_file() {
            return Err(AppError::path_rejected("The Notion link file is not a regular file"));
        }
    }
    let text = format!("{}\n", serde_json::to_string_pretty(link).map_err(AppError::internal)?);
    let tmp = dir.join(format!(".notion.json.{}.tmp", std::process::id()));
    std::fs::write(&tmp, text)?;
    std::fs::rename(&tmp, &file).inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })?;
    Ok(())
}

// ---------------------------------------------------------------- state and the HTTP call

struct NotionState {
    running: Mutex<HashSet<PathBuf>>,
    pace: Mutex<Duration>,
}

fn st(s: &Services) -> Arc<NotionState> {
    s.singleton("notion:state", || NotionState { running: Mutex::new(HashSet::new()), pace: Mutex::new(DEFAULT_PACE) })
}

/// Gap between consecutive write (and paged read) requests; tests pass zero.
pub fn set_pace(s: &Services, d: Duration) {
    *st(s).pace.lock() = d;
}

fn require_ws(root: Option<&Path>) -> AppResult<&Path> {
    root.ok_or_else(|| AppError::new(ErrorCode::NoWorkspace, "Open a project folder first."))
}

fn token(s: &Services) -> AppResult<String> {
    match s.secrets.get(TOKEN_SECRET)?.filter(|t| !t.is_empty()) {
        Some(t) => {
            orbyte_core::redact::REDACTOR.register(&t);
            Ok(t)
        }
        None => Err(AppError::new(ErrorCode::PermissionDenied, "Connect Notion first (paste an integration secret).")),
    }
}

fn notion_error(status: u16, body: Option<&Value>, retry_after: Option<&str>, what: &str) -> AppError {
    let msg = body.and_then(|b| b.get("message")).and_then(Value::as_str).map(|m| orbyte_core::redact::redact(&clean(m, 200))).unwrap_or_default();
    match status {
        401 => AppError::new(ErrorCode::PermissionDenied, "Notion rejected the integration secret (401). Check it in Notion and connect again."),
        403 => AppError::new(ErrorCode::PermissionDenied, format!("Notion refused {what} (403): the integration lacks permission. Give it read, update and insert content access in its Notion settings.")),
        404 => AppError::not_found(format!("Notion could not find that database while {what} (404). In Notion open the database, choose ••• → Connections and add your integration, then try again.")),
        409 => AppError::new(ErrorCode::Conflict, format!("Notion reported a conflict while {what} (409). Wait a moment and run Sync again.")),
        429 => {
            let secs: Option<f64> = retry_after.and_then(|r| r.trim().parse().ok()).filter(|x: &f64| x.is_finite() && *x > 0.0);
            let wait = secs.map(|x| format!("{} seconds", x.ceil().min(3600.0) as u64)).unwrap_or_else(|| "a few seconds".into());
            AppError::busy(format!("Notion is rate-limiting requests. Wait {wait} and run Sync again; items already synced stay synced."))
        }
        400 | 422 => AppError::validation(format!("Notion rejected the request while {what}{}", if msg.is_empty() { ".".to_string() } else { format!(": {msg}") })),
        _ => AppError::new(ErrorCode::Internal, format!("Notion returned status {status} while {what}.")),
    }
}

/// End-to-end tests only (never in a release build): `ORBYTE_E2E_NOTION_URL` sends calls to a local fake Notion.
fn transport_url(url: &str) -> String {
    if cfg!(debug_assertions) {
        if let Ok(base) = std::env::var("ORBYTE_E2E_NOTION_URL") {
            static LOCAL: Lazy<Regex> = Lazy::new(|| Regex::new(r"^http://127\.0\.0\.1:\d{1,5}$").unwrap());
            if LOCAL.is_match(&base) {
                if let Some(rest) = url.strip_prefix(NOTION_API) {
                    return format!("{base}/v1{rest}");
                }
            }
        }
    }
    url.to_string()
}

/// One call to the fixed Notion API. `path` must start with "/" and contain only validated ids.
async fn call(s: &Services, tok: &str, method: &str, path: &str, body: Option<Value>, what: &str) -> AppResult<Value> {
    let url = format!("{NOTION_API}{path}");
    if !url.starts_with("https://api.notion.com/v1/") {
        return Err(AppError::new(ErrorCode::Internal, "Refused to contact a host other than api.notion.com."));
    }
    let mut req = HttpRequest::new(method, transport_url(&url))
        .header("Authorization", format!("Bearer {tok}"))
        .header("Notion-Version", NOTION_VERSION)
        .header("Accept", "application/json")
        .timeout(REQUEST_TIMEOUT);
    req.follow_redirects = false;
    req.max_bytes = MAX_RESPONSE_BYTES;
    if let Some(b) = body {
        req = req.header("Content-Type", "application/json").body(b.to_string());
    }
    let Ok(res) = http(s).send(req).await else {
        return Err(AppError::new(ErrorCode::Internal, format!("Could not reach Notion while {what}. Check your connection and try again.")));
    };
    let too_large = AppError::new(ErrorCode::TooLarge, format!("Notion's reply was too large while {what}."));
    if res.header("content-length").and_then(|v| v.trim().parse::<u64>().ok()).is_some_and(|n| n as usize > MAX_RESPONSE_BYTES) {
        return Err(too_large);
    }
    if res.too_large || res.body.len() > MAX_RESPONSE_BYTES {
        return Err(too_large);
    }
    let json: Option<Value> = serde_json::from_str(&res.body).ok();
    if !res.ok() {
        return Err(notion_error(res.status, json.as_ref(), res.header("retry-after"), what));
    }
    json.ok_or_else(|| unexpected(what))
}

// ---------------------------------------------------------------- operations

#[derive(Debug, Clone, Serialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Linked {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub database_title: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NotionStatus {
    pub connected: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub linked: Option<Linked>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct NotionTodo {
    pub title: String,
    pub done: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SyncResult {
    pub todos: Vec<NotionTodo>,
    pub created: usize,
    pub updated: usize,
    pub pulled: usize,
    pub skipped: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TodayItem {
    pub id: String,
    pub title: String,
    pub done: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Today {
    pub date_column: Option<String>,
    pub items: Vec<TodayItem>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Added {
    pub added: bool,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub database_title: Option<String>,
    pub date_column: Option<String>,
}

pub fn status(s: &Services, root: Option<&Path>) -> NotionStatus {
    let connected = s.secrets.get(TOKEN_SECRET).ok().flatten().is_some_and(|t| !t.is_empty());
    let name = if connected { s.secrets.get(NAME_SECRET).ok().flatten().filter(|n| !n.is_empty()) } else { None };
    let linked = root.and_then(read_link).map(|l| Linked { database_title: l.database_title });
    NotionStatus { connected, name, linked }
}

pub async fn connect(s: &Services, token_in: &str) -> AppResult<NotionStatus> {
    if s.secrets.get(TOKEN_SECRET)?.is_some_and(|t| !t.is_empty()) {
        return Err(AppError::new(ErrorCode::Conflict, "Notion is already connected. Disconnect it first to use a different integration secret."));
    }
    let tok = token_in.trim();
    orbyte_core::redact::REDACTOR.register(tok);
    let what = "checking the integration secret";
    let me = check_me(&call(s, tok, "GET", "/users/me", None, what).await?).ok_or_else(|| unexpected(what))?;
    let name = clean(&me.name.chars().map(|c| if (c as u32) <= 0x1f || c as u32 == 0x7f { ' ' } else { c }).collect::<String>(), 70);
    s.secrets.set(TOKEN_SECRET, tok)?;
    if let Err(e) = s.secrets.set(NAME_SECRET, &name) {
        let _ = s.secrets.delete(TOKEN_SECRET);
        return Err(e);
    }
    Ok(NotionStatus { connected: true, name: (!name.is_empty()).then_some(name), linked: None })
}

pub fn disconnect(s: &Services) -> AppResult<NotionStatus> {
    s.secrets.delete(TOKEN_SECRET)?;
    s.secrets.delete(NAME_SECRET)?;
    Ok(NotionStatus { connected: s.secrets.get(TOKEN_SECRET)?.is_some(), name: None, linked: None })
}

pub async fn link(s: &Services, root: Option<&Path>, database: &str) -> AppResult<NotionStatus> {
    let root = require_ws(root)?;
    let Some(id) = parse_database_id(database) else { return Err(AppError::validation("Paste the link of a Notion database (or its 32-character id).")) };
    let tok = token(s)?;
    let what = "reading the database";
    let db = check_database(&call(s, &tok, "GET", &format!("/databases/{id}"), None, what).await?).ok_or_else(|| unexpected(what))?;
    let (title, checkbox) = pick_columns(&db.props)?;
    let database_title = clean(&db.title, 300);
    write_link(root, &LinkFile { version: 1, database_id: id, database_title: (!database_title.is_empty()).then_some(database_title), title_property: title, checkbox_property: checkbox })?;
    Ok(status(s, Some(root)))
}

pub fn unlink(s: &Services, root: Option<&Path>) -> AppResult<NotionStatus> {
    let root = require_ws(root)?;
    let dir = root.join(".orbyte");
    if is_link(&dir) {
        return Err(AppError::path_rejected("The .orbyte folder cannot be a link"));
    }
    let abs = dir.join("notion.json");
    if let Ok(m) = std::fs::symlink_metadata(&abs) {
        if !m.file_type().is_file() {
            return Err(AppError::path_rejected("The Notion link file is not a regular file"));
        }
        std::fs::remove_file(&abs)?;
    }
    Ok(status(s, Some(root)))
}

#[derive(Debug, Clone)]
struct Remote {
    id: String,
    title: String,
    done: bool,
}

fn remote_of(p: &Page, link: &LinkFile) -> AppResult<Option<Remote>> {
    let t = p.properties.get(&link.title_property).and_then(|v| {
        let o = v.as_object()?;
        (o.get("type")?.as_str()? == "title").then_some(())?;
        rich_text(o.get("title")?)
    });
    let c = p.properties.get(&link.checkbox_property).and_then(|v| {
        let o = v.as_object()?;
        (o.get("type")?.as_str()? == "checkbox").then_some(())?;
        o.get("checkbox")?.as_bool()
    });
    let (Some(t), Some(c)) = (t, c) else {
        return Err(AppError::validation(format!(
            "The linked Notion columns (\"{}\" and \"{}\") were renamed, removed or changed type. Unlink and link the database again.",
            clean(&link.title_property, 60),
            clean(&link.checkbox_property, 60)
        )));
    };
    let title = clean(&t, NOTION_MAX_TITLE);
    // a page with no title is not a to-do item
    Ok((!title.is_empty()).then(|| Remote { id: p.id.clone(), title, done: c }))
}

async fn gap(s: &Services) {
    let p = *st(s).pace.lock();
    if !p.is_zero() {
        tokio::time::sleep(p).await;
    }
}

async fn read_all(s: &Services, tok: &str, link: &LinkFile) -> AppResult<Vec<Remote>> {
    let mut out = vec![];
    let mut cursor: Option<String> = None;
    let mut seen = 0usize;
    let what = "reading the database";
    for n in 0..MAX_QUERY_REQUESTS {
        if n > 0 {
            gap(s).await;
        }
        let mut body = json!({ "page_size": 100 });
        if let Some(c) = &cursor {
            body["start_cursor"] = json!(c);
        }
        let r = check_query(&call(s, tok, "POST", &format!("/databases/{}/query", link.database_id), Some(body), what).await?).ok_or_else(|| unexpected(what))?;
        for p in &r.results {
            seen += 1;
            if p.gone {
                continue;
            }
            if let Some(item) = remote_of(p, link)? {
                out.push(item);
            }
        }
        if !r.has_more {
            return Ok(out);
        }
        match &r.next_cursor {
            Some(nc) if Some(nc) != cursor.as_ref() => {}
            _ => return Err(AppError::new(ErrorCode::Internal, "Notion returned an unexpected page cursor while reading the database.")),
        }
        if seen >= MAX_NOTION_PAGES {
            return Err(AppError::new(
                ErrorCode::TooLarge,
                format!("This Notion database has more than {MAX_NOTION_PAGES} items. Orbyte will not sync it, because items it could not read might be created again as duplicates."),
            ));
        }
        cursor = r.next_cursor;
    }
    Err(AppError::new(ErrorCode::Internal, "Notion kept returning more pages than expected while reading the database."))
}

/// Insertion-ordered multimap (the TS code relies on `Map` order).
struct Groups<T> {
    keys: Vec<String>,
    map: HashMap<String, Vec<T>>,
}
impl<T> Groups<T> {
    fn new() -> Self {
        Self { keys: vec![], map: HashMap::new() }
    }
    fn push(&mut self, k: String, v: T) {
        if !self.map.contains_key(&k) {
            self.keys.push(k.clone());
        }
        self.map.entry(k).or_default().push(v);
    }
    fn get(&self, k: &str) -> Option<&Vec<T>> {
        self.map.get(k)
    }
    fn has(&self, k: &str) -> bool {
        self.map.contains_key(k)
    }
}

struct RunGuard(Arc<NotionState>, PathBuf);
impl Drop for RunGuard {
    fn drop(&mut self) {
        self.0.running.lock().remove(&self.1);
    }
}

/// Two-way merge by normalized title. Per title: done = (any local copy is done) OR (any Notion copy is done).
/// Only local -> one new Notion page; only Notion -> returned for the renderer to add; on both -> every copy takes
/// the merged done flag. Nothing is deleted; a checkbox only moves towards done. Sequential; the first 429 stops it.
pub async fn sync(s: &Services, root: Option<&Path>, todos: &[NotionTodo]) -> AppResult<SyncResult> {
    let root = require_ws(root)?;
    let state = st(s);
    if !state.running.lock().insert(root.to_path_buf()) {
        return Err(AppError::busy("A Notion sync is already running for this project."));
    }
    let _guard = RunGuard(state.clone(), root.to_path_buf());
    let Some(link) = read_link(root) else { return Err(AppError::not_found("This project is not linked to a Notion database yet. Link one first.")) };
    let tok = token(s)?;
    let remote = read_all(s, &tok, &link).await?;

    let mut remote_by: Groups<Remote> = Groups::new();
    for r in remote {
        remote_by.push(normalize_title(&r.title), r);
    }
    let mut local_by: Groups<&NotionTodo> = Groups::new();
    for t in todos {
        local_by.push(normalize_title(&t.title), t);
    }
    let merged_done = |k: &str| local_by.get(k).is_some_and(|v| v.iter().any(|t| t.done)) || remote_by.get(k).is_some_and(|v| v.iter().any(|r| r.done));

    // Notion-only titles, one per title, in Notion order, as many as still fit in the list.
    let room = NOTION_MAX_TODOS.saturating_sub(todos.len());
    let only_remote: Vec<&String> = remote_by.keys.iter().filter(|k| !local_by.has(k)).collect();
    let pulled_keys: Vec<&String> = only_remote.iter().take(room).copied().collect();

    let mut out: Vec<NotionTodo> = todos.iter().map(|t| NotionTodo { title: t.title.clone(), done: merged_done(&normalize_title(&t.title)) }).collect();
    for k in &pulled_keys {
        out.push(NotionTodo { title: remote_by.get(k).unwrap()[0].title.clone(), done: merged_done(k) });
    }

    let mut to_patch: Vec<(String, bool)> = vec![];
    for k in local_by.keys.iter().chain(pulled_keys.iter().copied()) {
        let done = merged_done(k);
        for r in remote_by.get(k).map(|v| v.as_slice()).unwrap_or(&[]) {
            if r.done != done {
                to_patch.push((r.id.clone(), done));
            }
        }
    }
    let to_create: Vec<(String, bool)> = local_by.keys.iter().filter(|k| !remote_by.has(k)).map(|k| (clean(&local_by.get(k).unwrap()[0].title, NOTION_MAX_TITLE), merged_done(k))).collect();

    let (mut updated, mut created) = (0, 0);
    for (id, done) in &to_patch {
        gap(s).await;
        let what = "updating a to-do in Notion";
        let mut props = Map::new();
        props.insert(link.checkbox_property.clone(), json!({ "checkbox": done }));
        let v = call(s, &tok, "PATCH", &format!("/pages/{id}"), Some(json!({ "properties": props })), what).await?;
        check_written(&v).ok_or_else(|| unexpected(what))?;
        updated += 1;
    }
    for (title, done) in &to_create {
        gap(s).await;
        let what = "adding a to-do to Notion";
        let mut props = Map::new();
        props.insert(link.title_property.clone(), json!({ "title": [{ "text": { "content": title } }] }));
        props.insert(link.checkbox_property.clone(), json!({ "checkbox": done }));
        let v = call(s, &tok, "POST", "/pages", Some(json!({ "parent": { "database_id": link.database_id }, "properties": props })), what).await?;
        check_written(&v).ok_or_else(|| unexpected(what))?;
        created += 1;
    }
    Ok(SyncResult { todos: out, created, updated, pulled: pulled_keys.len(), skipped: only_remote.len() - pulled_keys.len() })
}

/// Items dated `date` in the linked database's date column, or its open items when it has none. Read only.
pub async fn today(s: &Services, root: Option<&Path>, date: &str) -> AppResult<Today> {
    let root = require_ws(root)?;
    let Some(link) = read_link(root) else { return Err(AppError::not_found("Link a Notion database in the To-do tab first.")) };
    let tok = token(s)?;
    let what = "reading the database";
    let db = check_database(&call(s, &tok, "GET", &format!("/databases/{}", link.database_id), None, what).await?).ok_or_else(|| unexpected(what))?;
    let date_column = pick_date_column(&db.props);
    let filter = match &date_column {
        Some(c) => json!({ "property": c, "date": { "equals": date } }),
        None => json!({ "property": link.checkbox_property, "checkbox": { "equals": false } }),
    };
    let what = "reading today's items";
    let r = check_query(&call(s, &tok, "POST", &format!("/databases/{}/query", link.database_id), Some(json!({ "page_size": 100, "filter": filter })), what).await?).ok_or_else(|| unexpected(what))?;
    let mut items = vec![];
    for p in r.results.iter().filter(|p| !p.gone) {
        if let Some(x) = remote_of(p, &link)? {
            items.push(TodayItem { id: x.id, title: x.title, done: x.done });
        }
    }
    Ok(Today { date_column, items })
}

/// Ticks or unticks one item of the linked database (a click in the Today tab).
pub async fn set_done(s: &Services, root: Option<&Path>, id: &str, done: bool) -> AppResult<Value> {
    let root = require_ws(root)?;
    let Some(link) = read_link(root) else { return Err(AppError::not_found("Link a Notion database in the To-do tab first.")) };
    if !NOTION_ID.is_match(id) {
        return Err(AppError::validation("Not a Notion page id."));
    }
    let what = "updating a to-do in Notion";
    let mut props = Map::new();
    props.insert(link.checkbox_property.clone(), json!({ "checkbox": done }));
    let v = call(s, &token(s)?, "PATCH", &format!("/pages/{id}"), Some(json!({ "properties": props })), what).await?;
    check_written(&v).ok_or_else(|| unexpected(what))?;
    Ok(json!({ "saved": true }))
}

/// One new, unticked item in the linked database. With `date` it is a planner item (the date column is set; a
/// database without one is refused). Only POST /pages on the linked database.
pub async fn add(s: &Services, root: Option<&Path>, title_in: &str, date: Option<&str>) -> AppResult<Added> {
    let root = require_ws(root)?;
    let Some(link) = read_link(root) else { return Err(AppError::not_found("This project is not linked to a Notion database yet. Link one in Notes > Notion first.")) };
    let title = clean(title_in, NOTION_MAX_TITLE);
    if title.is_empty() {
        return Err(AppError::validation("Nothing to add: the item has no text."));
    }
    if date.is_some_and(|d| !DATE.is_match(d)) {
        return Err(AppError::validation("Not a date."));
    }
    let tok = token(s)?;
    let mut date_column = None;
    if date.is_some() {
        let what = "reading the database";
        let db = check_database(&call(s, &tok, "GET", &format!("/databases/{}", link.database_id), None, what).await?).ok_or_else(|| unexpected(what))?;
        date_column = pick_date_column(&db.props);
        if date_column.is_none() {
            return Err(AppError::validation(
                "That Notion database has no date column, so it cannot hold an item for a day. Add a Date property to it in Notion, or add the item without \"for today\".",
            ));
        }
    }
    let mut props = Map::new();
    props.insert(link.title_property.clone(), json!({ "title": [{ "text": { "content": title } }] }));
    props.insert(link.checkbox_property.clone(), json!({ "checkbox": false }));
    if let (Some(c), Some(d)) = (&date_column, date) {
        props.insert(c.clone(), json!({ "date": { "start": d } }));
    }
    let what = "adding an item to Notion";
    let v = call(s, &tok, "POST", "/pages", Some(json!({ "parent": { "database_id": link.database_id }, "properties": props })), what).await?;
    check_written(&v).ok_or_else(|| unexpected(what))?;
    Ok(Added { added: true, title, database_title: link.database_title, date_column })
}

// ---------------------------------------------------------------- channels

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ConnectReq {
    token: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LinkReq {
    database: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SyncReq {
    todos: Vec<NotionTodo>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TodayReq {
    date: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SetDoneReq {
    id: String,
    done: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AddReq {
    title: String,
    date: Option<String>,
}

static TOKEN_CHARS: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[A-Za-z0-9_-]+$").unwrap());

fn len16(s: &str) -> usize {
    s.encode_utf16().count()
}

/// `NotionConnectRequest`: trimmed, 20–300 URL-safe characters (so it can never break a header).
pub fn check_connect_token(t: &str) -> AppResult<String> {
    let t = t.trim();
    if !(20..=300).contains(&len16(t)) || !TOKEN_CHARS.is_match(t) {
        return Err(AppError::validation("Invalid request at token: That does not look like a Notion integration secret"));
    }
    Ok(t.to_string())
}

/// `NotionSyncRequest`: at most 500 items, titles trimmed 1–300.
pub fn check_todos(todos: Vec<NotionTodo>) -> AppResult<Vec<NotionTodo>> {
    if todos.len() > NOTION_MAX_TODOS {
        return Err(AppError::validation("Invalid request at todos: too many"));
    }
    todos
        .into_iter()
        .map(|t| {
            let title = t.title.trim().to_string();
            if !(1..=NOTION_MAX_TITLE).contains(&len16(&title)) {
                return Err(AppError::validation("Invalid request at todos: title"));
            }
            Ok(NotionTodo { title, done: t.done })
        })
        .collect()
}

pub fn register(r: &mut Router) {
    r.add("notion:status", Perm::Read, |ctx: Ctx, _: Empty| async move { Ok(status(&ctx.services, ctx.services.root(&ctx.project_id).as_deref())) });
    r.add("notion:connect", Perm::Write, |ctx: Ctx, q: ConnectReq| async move {
        let t = check_connect_token(&q.token)?;
        connect(&ctx.services, &t).await
    });
    r.add("notion:disconnect", Perm::Write, |ctx: Ctx, _: Empty| async move { disconnect(&ctx.services) });
    r.add("notion:link", Perm::Write, |ctx: Ctx, q: LinkReq| async move {
        let d = q.database.trim().to_string();
        if !(1..=2000).contains(&len16(&d)) {
            return Err(AppError::validation("Invalid request at database"));
        }
        link(&ctx.services, ctx.services.root(&ctx.project_id).as_deref(), &d).await
    });
    r.add("notion:unlink", Perm::Write, |ctx: Ctx, _: Empty| async move { unlink(&ctx.services, ctx.services.root(&ctx.project_id).as_deref()) });
    r.add("notion:sync", Perm::Write, |ctx: Ctx, q: SyncReq| async move {
        let todos = check_todos(q.todos)?;
        sync(&ctx.services, ctx.services.root(&ctx.project_id).as_deref(), &todos).await
    });
    r.add("notion:today", Perm::Read, |ctx: Ctx, q: TodayReq| async move {
        if !DATE.is_match(&q.date) {
            return Err(AppError::validation("Invalid request at date"));
        }
        today(&ctx.services, ctx.services.root(&ctx.project_id).as_deref(), &q.date).await
    });
    r.add("notion:setDone", Perm::Write, |ctx: Ctx, q: SetDoneReq| async move {
        if !NOTION_ID.is_match(&q.id) {
            return Err(AppError::validation("Invalid request at id"));
        }
        set_done(&ctx.services, ctx.services.root(&ctx.project_id).as_deref(), &q.id, q.done).await
    });
    r.add("notion:add", Perm::Write, |ctx: Ctx, q: AddReq| async move {
        let title = q.title.trim().to_string();
        if !(1..=NOTION_MAX_TITLE).contains(&len16(&title)) {
            return Err(AppError::validation("Invalid request at title"));
        }
        if q.date.as_deref().is_some_and(|d| !DATE.is_match(d)) {
            return Err(AppError::validation("Invalid request at date"));
        }
        add(&ctx.services, ctx.services.root(&ctx.project_id).as_deref(), &title, q.date.as_deref()).await
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    const HEX: &str = "0123456789abcdef0123456789abcdef";
    const DB: &str = "01234567-89ab-cdef-0123-456789abcdef";
    const VIEW: &str = "fedcba9876543210fedcba9876543210";

    #[test]
    fn parse_database_id_accepts() {
        for input in [
            format!("https://www.notion.so/My-Tasks-{HEX}?v={VIEW}"),
            format!("https://www.notion.so/acme/{HEX}?v={VIEW}"),
            format!("https://notion.so/{HEX}"),
            format!("https://acme.notion.site/Roadmap-{HEX}"),
            HEX.to_string(),
            HEX.to_uppercase(),
            format!("  {HEX}  "),
            DB.to_string(),
        ] {
            assert_eq!(parse_database_id(&input).as_deref(), Some(DB), "{input}");
        }
    }

    #[test]
    fn parse_database_id_rejects() {
        for input in [
            "hello".to_string(),
            String::new(),
            HEX[1..].to_string(),
            format!("{HEX}0"),
            format!("http://www.notion.so/{HEX}"),
            format!("https://evil.example/{HEX}"),
            format!("https://notion.so.evil.example/{HEX}"),
            format!("https://evilnotion.so/{HEX}"),
            format!("https://user:pw@www.notion.so/{HEX}"),
            format!("javascript:alert('{HEX}')"),
            "https://www.notion.so/".to_string(),
            format!("https://www.notion.so/My-Tasks?v={VIEW}"),
            format!("https://www.notion.so/not-hex-{}", "z".repeat(32)),
        ] {
            assert_eq!(parse_database_id(&input), None, "{input}");
        }
    }

    #[test]
    fn columns() {
        let p = |v: &[(&str, &str)]| v.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect::<Vec<_>>();
        assert_eq!(pick_columns(&p(&[("Name", "title"), ("Starred", "checkbox"), ("Completed", "checkbox")])).unwrap(), ("Name".into(), "Completed".into()));
        assert_eq!(pick_columns(&p(&[("Task", "title"), ("Urgent", "checkbox"), ("Blocked", "checkbox")])).unwrap(), ("Task".into(), "Urgent".into()));
        assert_eq!(pick_columns(&p(&[("Task", "title"), ("Status", "select"), ("Done", "checkbox")])).unwrap(), ("Task".into(), "Done".into()));
        assert_eq!(pick_date_column(&p(&[("Created", "date"), ("Due date", "date")])), Some("Due date".into()));
        assert_eq!(pick_date_column(&p(&[("Name", "title")])), None);
        assert_eq!(normalize_title("  Buy   MILK "), "buy milk");
    }

    #[test]
    fn connect_token_shape() {
        assert!(check_connect_token("secret with spaces and more than twenty").is_err());
        assert!(check_connect_token("short").is_err());
        assert!(check_connect_token(&format!("secret_{}", "Ab1".repeat(10))).is_ok());
        assert!(check_todos(vec![NotionTodo { title: "x".repeat(301), done: false }; 1]).is_err());
        assert!(check_todos(vec![NotionTodo { title: "x".into(), done: false }; 501]).is_err());
    }
}
