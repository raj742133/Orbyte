//! Claude Code IDE bridge (port of `ide-bridge/server.ts`): a loopback WebSocket MCP server that `claude` in Orbyte's
//! terminal connects to, so edits the CLI proposes are reviewed in Orbyte's editor and the CLI sees the open file and
//! selection.
//!
//! Security: binds 127.0.0.1 only, random port, random 32-byte token stored only in our lock file; the upgrade is
//! refused unless the token header matches exactly (constant time), the "mcp" subprotocol is offered, the Host header
//! names this loopback port, and no Origin header is present; message size is capped, binary frames and batches are
//! refused, every message and tool argument is validated; openDiff paths must resolve inside an open workspace;
//! Orbyte writes nothing on Accept: it hands the accepted text back and the CLI writes through its own tools.
use super::lock_file::{self, LockData, LockStamp, IDE_NAME};
use super::protocol::*;
use crate::diff::{apply_blocks, count_blocks, make_diff};
use futures::future::BoxFuture;
use futures::{SinkExt, StreamExt};
use orbyte_core::{AppError, AppResult, CancellationToken, ErrorCode};
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Weak};
use std::time::Duration;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::http::{HeaderValue, StatusCode};
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, WebSocketConfig};
use tokio_tungstenite::tungstenite::Message;

pub const AUTH_HEADER: &str = "x-claude-code-ide-authorization";
pub const SUBPROTOCOL: &str = "mcp";
pub const MAX_CLIENTS: usize = 4;
pub const MAX_PENDING_DIFFS: usize = 32;

/// Where an absolute path from the CLI lives in Orbyte.
#[derive(Debug, Clone, PartialEq)]
pub struct Located {
    pub project_id: String,
    /// Workspace-relative, '/'-separated.
    pub path: String,
    /// Current text, or None when the file does not exist yet.
    pub base: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct IdeStatus {
    pub enabled: bool,
    pub port: Option<u16>,
    pub clients: usize,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct IdeDiffInfo {
    pub id: String,
    pub project_id: String,
    pub path: String,
    pub tab_name: String,
    pub is_new: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct ApprovalPreview {
    pub path: String,
    pub base: Option<String>,
    pub proposed: String,
    pub diff: String,
}

pub type LocateFn = Arc<dyn Fn(String) -> BoxFuture<'static, AppResult<Located>> + Send + Sync>;

#[derive(Clone)]
pub struct BridgeOptions {
    pub lock_dir: PathBuf,
    pub ledger_file: PathBuf,
    pub version: String,
    pub workspace_folders: Arc<dyn Fn() -> Vec<String> + Send + Sync>,
    pub locate: LocateFn,
    /// `ide:diff` payloads (`{kind:"open",diff}` / `{kind:"close",id,projectId}`).
    pub on_diff: Arc<dyn Fn(Value) + Send + Sync>,
    pub on_status: Arc<dyn Fn(IdeStatus) + Send + Sync>,
    pub refresh: Duration,
}

struct Client {
    tx: mpsc::UnboundedSender<Message>,
    initialized: bool,
    cli_pid: Option<u32>,
}

struct Diff {
    info: IdeDiffInfo,
    client: u64,
    rpc_id: Value,
    base: Option<String>,
    proposed: String,
}

#[derive(Default)]
struct Inner {
    port: Option<u16>,
    token: String,
    stamp: Option<LockStamp>,
    folders: String,
    last_error: Option<String>,
    clients: HashMap<u64, Client>,
    next_client: u64,
    diffs: Vec<Diff>,
    stop: Option<CancellationToken>,
}

pub struct IdeBridge {
    o: BridgeOptions,
    inner: Mutex<Inner>,
    starting: tokio::sync::Mutex<()>,
    me: Weak<IdeBridge>,
}

/// Constant-time comparison of two strings (length is not secret).
pub fn safe_equal(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Upgrade check. Returns None when allowed, else the HTTP status to refuse with.
pub fn check_upgrade(remote_loopback: bool, headers: &[(String, String)], token: &str, port: u16) -> Option<u16> {
    let h = |name: &str| -> Option<String> {
        let v: Vec<&str> = headers.iter().filter(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str()).collect();
        (!v.is_empty()).then(|| v.join(","))
    };
    if !remote_loopback || h("origin").is_some() {
        return Some(403);
    }
    let host = h("host").unwrap_or_default().to_lowercase();
    if host != format!("127.0.0.1:{port}") && host != format!("localhost:{port}") {
        return Some(403);
    }
    if !h("sec-websocket-protocol").unwrap_or_default().split(',').any(|s| s.trim() == SUBPROTOCOL) {
        return Some(400);
    }
    match h(AUTH_HEADER) {
        Some(a) if safe_equal(&a, token) => None,
        _ => Some(401),
    }
}

fn random_token() -> String {
    format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple())
}

impl IdeBridge {
    pub fn new(o: BridgeOptions) -> Arc<Self> {
        Arc::new_cyclic(|me| IdeBridge { o, inner: Mutex::new(Inner::default()), starting: tokio::sync::Mutex::new(()), me: me.clone() })
    }

    pub fn status(&self) -> IdeStatus {
        let i = self.inner.lock();
        IdeStatus { enabled: true, port: i.port, clients: i.clients.values().filter(|c| c.initialized).count(), error: i.last_error.clone() }
    }
    fn emit_status(&self) {
        (self.o.on_status)(self.status());
    }
    pub fn port(&self) -> Option<u16> {
        self.inner.lock().port
    }
    /// Environment for an Orbyte terminal: selects this bridge for `claude` started there. Empty when not running.
    pub fn terminal_env(&self) -> Vec<(String, String)> {
        self.port().map(|p| vec![("CLAUDE_CODE_SSE_PORT".to_string(), p.to_string())]).unwrap_or_default()
    }

    fn send(&self, client: u64, msg: Value) {
        if let Some(c) = self.inner.lock().clients.get(&client) {
            let _ = c.tx.send(Message::Text(msg.to_string().into()));
        }
    }
    fn reply(&self, client: u64, id: &Value, result: Value) {
        self.send(client, json!({ "jsonrpc": JSONRPC, "id": id, "result": result }));
    }
    fn fail(&self, client: u64, id: Option<&Value>, code: i64, message: &str) {
        let m: String = message.chars().take(300).collect();
        self.send(client, json!({ "jsonrpc": JSONRPC, "id": id.cloned().unwrap_or(Value::Null), "error": { "code": code, "message": m } }));
    }

    /// Answers a pending openDiff (once) and tells the renderer it is gone.
    fn finish(&self, id: &str, parts: &[&str]) {
        let d = {
            let mut i = self.inner.lock();
            let Some(pos) = i.diffs.iter().position(|d| d.info.id == id) else { return };
            i.diffs.remove(pos)
        };
        self.reply(d.client, &d.rpc_id, text(parts));
        (self.o.on_diff)(json!({ "kind": "close", "id": d.info.id, "projectId": d.info.project_id }));
    }
    fn drop_client_diffs(&self, client: u64) {
        let gone: Vec<Diff> = {
            let mut i = self.inner.lock();
            let (gone, keep) = std::mem::take(&mut i.diffs).into_iter().partition(|d| d.client == client);
            i.diffs = keep;
            gone
        };
        for d in gone {
            (self.o.on_diff)(json!({ "kind": "close", "id": d.info.id, "projectId": d.info.project_id }));
        }
    }

    async fn open_diff(&self, c: u64, id: Value, args: serde_json::Map<String, Value>) {
        let Some(a) = open_diff_args(&args) else { return self.fail(c, Some(&id), RPC_INVALID_PARAMS, "Invalid openDiff arguments") };
        if a.old_file_path != a.new_file_path {
            return self.fail(c, Some(&id), RPC_INVALID_PARAMS, "Orbyte shows a diff of one file against itself only");
        }
        if self.inner.lock().diffs.len() >= MAX_PENDING_DIFFS {
            return self.fail(c, Some(&id), RPC_INTERNAL, "Too many diffs are waiting in Orbyte");
        }
        let at = match (self.o.locate)(a.new_file_path.clone()).await {
            Ok(at) => at,
            Err(e) => return self.fail(c, Some(&id), RPC_INVALID_PARAMS, &e.message),
        };
        if !self.inner.lock().clients.contains_key(&c) {
            return; // the CLI left while we looked
        }
        // A second openDiff with the same tab name replaces the first.
        let same: Vec<String> = self.inner.lock().diffs.iter().filter(|d| d.client == c && d.info.tab_name == a.tab_name).map(|d| d.info.id.clone()).collect();
        for d in same {
            self.finish(&d, &["TAB_CLOSED"]);
        }
        let info = IdeDiffInfo { id: uuid::Uuid::new_v4().to_string(), project_id: at.project_id, path: at.path, tab_name: a.tab_name, is_new: at.base.is_none() };
        self.inner.lock().diffs.push(Diff { info: info.clone(), client: c, rpc_id: id, base: at.base, proposed: a.new_file_contents });
        (self.o.on_diff)(json!({ "kind": "open", "diff": info }));
    }

    fn close_tabs(&self, c: u64, which: &dyn Fn(&IdeDiffInfo) -> bool) -> usize {
        let ids: Vec<String> = self.inner.lock().diffs.iter().filter(|d| d.client == c && which(&d.info)).map(|d| d.info.id.clone()).collect();
        for id in &ids {
            self.finish(id, &["TAB_CLOSED"]);
        }
        ids.len()
    }

    async fn call_tool(&self, c: u64, id: Value, params: Option<Value>) {
        let Some((name, args)) = tool_call(&params) else { return self.fail(c, Some(&id), RPC_INVALID_PARAMS, "Invalid tools/call parameters") };
        match name.as_str() {
            "openDiff" => self.open_diff(c, id, args).await,
            "close_tab" => match close_tab_args(&args) {
                Some(t) => {
                    self.close_tabs(c, &|d| d.tab_name == t);
                    self.reply(c, &id, text(&["TAB_CLOSED"]));
                }
                None => self.fail(c, Some(&id), RPC_INVALID_PARAMS, "Invalid close_tab arguments"),
            },
            "closeAllDiffTabs" => {
                if !args.is_empty() {
                    return self.fail(c, Some(&id), RPC_INVALID_PARAMS, "closeAllDiffTabs takes no arguments");
                }
                let n = self.close_tabs(c, &|_| true);
                self.reply(c, &id, text(&[&format!("CLOSED_{n}_DIFF_TABS")]));
            }
            "getDiagnostics" => {
                if !diagnostics_args_ok(&args) {
                    return self.fail(c, Some(&id), RPC_INVALID_PARAMS, "Invalid getDiagnostics arguments");
                }
                // Orbyte has no language server diagnostics: an empty list is a truthful answer.
                self.reply(c, &id, text(&["[]"]));
            }
            "set_permission_mode" => {
                if !permission_mode_args_ok(&args) {
                    return self.fail(c, Some(&id), RPC_INVALID_PARAMS, "Invalid set_permission_mode arguments");
                }
                self.reply(c, &id, text(&["OK"]));
            }
            _ => self.fail(c, Some(&id), RPC_INVALID_PARAMS, "Unknown tool"),
        }
    }

    fn on_message(&self, c: u64, raw: &str) {
        let Ok(json) = serde_json::from_str::<Value>(raw) else { return self.fail(c, None, RPC_PARSE_ERROR, "Parse error") };
        if json.is_array() {
            return self.fail(c, None, RPC_INVALID_REQUEST, "Batches are not supported");
        }
        let Some(m) = parse_incoming(&json) else {
            let is_response = json.as_object().map(|o| o.contains_key("result") || o.contains_key("error")).unwrap_or(false);
            if !is_response {
                self.fail(c, None, RPC_INVALID_REQUEST, "Invalid request");
            }
            return;
        };
        let Some(id) = m.id else {
            // Notifications: never answered.
            let changed = {
                let mut i = self.inner.lock();
                let Some(cl) = i.clients.get_mut(&c) else { return };
                match m.method.as_str() {
                    "notifications/initialized" => {
                        cl.initialized = true;
                        true
                    }
                    "ide_connected" => {
                        if let Some(pid) = m.params.as_ref().and_then(|p| p.get("pid")).and_then(Value::as_u64).filter(|p| *p > 0 && *p <= u32::MAX as u64) {
                            cl.cli_pid = Some(pid as u32);
                        }
                        let was = cl.initialized;
                        cl.initialized = true;
                        !was
                    }
                    _ => false,
                }
            };
            if changed {
                self.emit_status();
            }
            return;
        };
        match m.method.as_str() {
            "initialize" => match initialize_version(&m.params) {
                Some(v) => self.reply(c, &id, json!({ "protocolVersion": negotiate_version(&v), "capabilities": { "tools": { "listChanged": false } }, "serverInfo": { "name": IDE_NAME, "version": self.o.version } })),
                None => self.fail(c, Some(&id), RPC_INVALID_PARAMS, "Invalid initialize parameters"),
            },
            "ping" => self.reply(c, &id, json!({})),
            "tools/list" => self.reply(c, &id, json!({ "tools": tools() })),
            "tools/call" => {
                let me = self.me.clone();
                let params = m.params;
                tokio::spawn(async move {
                    if let Some(b) = me.upgrade() {
                        b.call_tool(c, id, params).await;
                    }
                });
            }
            _ => self.fail(c, Some(&id), RPC_METHOD_NOT_FOUND, "Method not found"),
        }
    }

    fn write_lock(&self) -> std::io::Result<()> {
        let (port, token) = {
            let i = self.inner.lock();
            let Some(p) = i.port else { return Ok(()) };
            (p, i.token.clone())
        };
        let list = (self.o.workspace_folders)();
        let next = lock_file::write_lock_file(&self.o.lock_dir, port, &LockData { workspace_folders: list.clone(), pid: std::process::id(), ide_name: IDE_NAME.into(), transport: "ws".into(), running_in_windows: cfg!(windows), auth_token: token })?;
        {
            let mut i = self.inner.lock();
            i.stamp = Some(next);
            i.folders = serde_json::to_string(&list).unwrap_or_default();
        }
        let mut ledger: Vec<LockStamp> = lock_file::read_ledger(&self.o.ledger_file).into_iter().filter(|e| !(e.port == next.port && e.pid == next.pid)).collect();
        ledger.push(next);
        lock_file::write_ledger(&self.o.ledger_file, &ledger)
    }

    /// Rewrites the lock file if the open workspaces changed.
    pub fn refresh(&self) {
        let same = {
            let i = self.inner.lock();
            i.port.is_none() || serde_json::to_string(&(self.o.workspace_folders)()).unwrap_or_default() == i.folders
        };
        if !same {
            let _ = self.write_lock();
        }
    }

    /// Starts the server and writes the lock file. Resolves to the port. Idempotent.
    pub async fn start(&self) -> AppResult<u16> {
        if let Some(p) = self.port() {
            return Ok(p);
        }
        let _g = self.starting.lock().await;
        if let Some(p) = self.port() {
            return Ok(p);
        }
        match self.start_now().await {
            Ok(p) => Ok(p),
            Err(e) => {
                self.inner.lock().last_error = Some(e.message.chars().take(300).collect());
                self.emit_status();
                Err(e)
            }
        }
    }

    async fn start_now(&self) -> AppResult<u16> {
        let alive = lock_file::live_pids().await;
        lock_file::sweep_stale_locks(&self.o.lock_dir, &self.o.ledger_file, &|p| alive.contains(&p));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.map_err(|e| AppError::new(ErrorCode::Internal, format!("The IDE bridge could not start: {e}")))?;
        let port = listener.local_addr().map_err(AppError::internal)?.port();
        let stop = CancellationToken::new();
        {
            let mut i = self.inner.lock();
            i.token = random_token();
            i.port = Some(port);
            i.stop = Some(stop.clone());
        }
        if let Err(e) = self.write_lock() {
            let mut i = self.inner.lock();
            i.port = None;
            i.stop = None;
            return Err(AppError::new(ErrorCode::Internal, format!("The IDE lock file could not be written: {e}")));
        }
        let me = self.me.clone();
        let s2 = stop.clone();
        tokio::spawn(async move {
            loop {
                let accepted = tokio::select! {
                    _ = s2.cancelled() => return,
                    a = listener.accept() => a,
                };
                let Ok((sock, peer)) = accepted else { continue };
                let Some(b) = me.upgrade() else { return };
                let s3 = s2.clone();
                tokio::spawn(async move { b.connection(sock, peer.ip().is_loopback(), port, s3).await });
            }
        });
        let me = self.me.clone();
        let s4 = stop.clone();
        let every = self.o.refresh;
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = s4.cancelled() => return,
                    _ = tokio::time::sleep(every) => {}
                }
                match me.upgrade() {
                    Some(b) => b.refresh(),
                    None => return,
                }
            }
        });
        self.inner.lock().last_error = None;
        self.emit_status();
        Ok(port)
    }

    async fn connection(self: Arc<Self>, sock: tokio::net::TcpStream, loopback: bool, port: u16, stop: CancellationToken) {
        let token = self.inner.lock().token.clone();
        let full = self.inner.lock().clients.len() >= MAX_CLIENTS;
        let check = |req: &Request, mut resp: Response| -> Result<Response, ErrorResponse> {
            let headers: Vec<(String, String)> = req.headers().iter().map(|(k, v)| (k.as_str().to_string(), v.to_str().unwrap_or("").to_string())).collect();
            let refused = check_upgrade(loopback, &headers, &token, port).or(if full { Some(503) } else { None });
            if let Some(code) = refused {
                let mut r = ErrorResponse::new(None);
                *r.status_mut() = StatusCode::from_u16(code).unwrap_or(StatusCode::FORBIDDEN);
                return Err(r);
            }
            resp.headers_mut().insert("sec-websocket-protocol", HeaderValue::from_static(SUBPROTOCOL));
            Ok(resp)
        };
        let mut cfg = WebSocketConfig::default();
        cfg.max_message_size = Some(MAX_MESSAGE_BYTES);
        cfg.max_frame_size = Some(MAX_MESSAGE_BYTES);
        let Ok(ws) = tokio_tungstenite::accept_hdr_async_with_config(sock, check, Some(cfg)).await else { return };
        let (mut sink, mut stream) = ws.split();
        let (tx, mut rx) = mpsc::unbounded_channel::<Message>();
        let cid = {
            let mut i = self.inner.lock();
            i.next_client += 1;
            let id = i.next_client;
            i.clients.insert(id, Client { tx: tx.clone(), initialized: false, cli_pid: None });
            id
        };
        let writer = tokio::spawn(async move {
            while let Some(m) = rx.recv().await {
                let close = matches!(m, Message::Close(_));
                if sink.send(m).await.is_err() || close {
                    break;
                }
            }
            let _ = sink.close().await;
        });
        loop {
            let msg = tokio::select! {
                _ = stop.cancelled() => break,
                m = stream.next() => m,
            };
            match msg {
                Some(Ok(Message::Text(t))) => self.on_message(cid, t.as_str()),
                Some(Ok(Message::Binary(_))) => {
                    let _ = tx.send(Message::Close(Some(CloseFrame { code: CloseCode::Unsupported, reason: "Text frames only".into() })));
                    break;
                }
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                _ => {}
            }
        }
        self.inner.lock().clients.remove(&cid);
        drop(tx);
        let _ = tokio::time::timeout(Duration::from_secs(2), writer).await;
        self.drop_client_diffs(cid);
        self.emit_status();
    }

    pub async fn stop(&self) {
        let _g = self.starting.lock().await;
        let (stop, stamp, clients) = {
            let mut i = self.inner.lock();
            let clients: Vec<u64> = i.clients.keys().copied().collect();
            (i.stop.take(), i.stamp.take(), clients)
        };
        for c in clients {
            self.drop_client_diffs(c);
        }
        if let Some(s) = stop {
            s.cancel();
        }
        self.inner.lock().clients.clear();
        if let Some(s) = stamp {
            lock_file::remove_lock_file(&self.o.lock_dir, &s);
            let ledger: Vec<LockStamp> = lock_file::read_ledger(&self.o.ledger_file).into_iter().filter(|e| !(e.port == s.port && e.pid == s.pid)).collect();
            let _ = lock_file::write_ledger(&self.o.ledger_file, &ledger);
        }
        self.inner.lock().port = None;
        self.emit_status();
    }

    fn notify(&self, method: &str, params: Value) -> usize {
        let i = self.inner.lock();
        let msg = json!({ "jsonrpc": JSONRPC, "method": method, "params": params }).to_string();
        let mut n = 0;
        for c in i.clients.values().filter(|c| c.initialized) {
            let _ = c.tx.send(Message::Text(msg.clone().into()));
            n += 1;
        }
        n
    }
    pub fn selection_changed(&self, p: Value) -> usize {
        self.notify("selection_changed", p)
    }
    pub fn at_mentioned(&self, p: Value) -> usize {
        self.notify("at_mentioned", p)
    }
    pub fn pending(&self) -> Vec<IdeDiffInfo> {
        self.inner.lock().diffs.iter().map(|d| d.info.clone()).collect()
    }

    fn gone() -> AppError {
        AppError::not_found("This change is no longer waiting for a decision.")
    }

    pub fn preview(&self, id: &str) -> AppResult<ApprovalPreview> {
        let i = self.inner.lock();
        let d = i.diffs.iter().find(|d| d.info.id == id).ok_or_else(Self::gone)?;
        Ok(ApprovalPreview { path: d.info.path.clone(), base: d.base.clone(), proposed: d.proposed.clone(), diff: make_diff(&d.info.path, d.base.as_deref().unwrap_or(""), &d.proposed)? })
    }

    pub fn decide(&self, id: &str, accept: bool, keep: Option<&[usize]>) -> AppResult<()> {
        let (path, base, proposed) = {
            let i = self.inner.lock();
            let d = i.diffs.iter().find(|d| d.info.id == id).ok_or_else(Self::gone)?;
            (d.info.path.clone(), d.base.clone(), d.proposed.clone())
        };
        if !accept {
            self.finish(id, &["DIFF_REJECTED"]);
            return Ok(());
        }
        let mut out = proposed.clone();
        if let Some(keep) = keep {
            let full = make_diff(&path, base.as_deref().unwrap_or(""), &proposed)?;
            let total = count_blocks(&full);
            let kept: std::collections::HashSet<usize> = keep.iter().copied().filter(|i| *i < total).collect();
            if kept.is_empty() {
                return Err(AppError::validation("Keep at least one change, or reject."));
            }
            if kept.len() < total {
                out = apply_blocks(&full, &kept, if proposed.contains("\r\n") { "\r\n" } else { "\n" });
            }
        }
        self.finish(id, &["FILE_SAVED", &out]);
        Ok(())
    }
}

/// Selection notification params from 1-based inclusive lines of `content` (None = no selection).
pub fn selection_params(abs: &str, content: &str, start: Option<usize>, end: Option<usize>) -> Value {
    let file_url = url::Url::from_file_path(abs).map(|u| u.to_string()).unwrap_or_else(|_| format!("file:///{}", abs.replace('\\', "/")));
    let (Some(start), Some(end)) = (start, end) else {
        return json!({ "text": "", "filePath": abs, "fileUrl": file_url, "selection": { "start": { "line": 0, "character": 0 }, "end": { "line": 0, "character": 0 }, "isEmpty": true } });
    };
    let norm = content.replace("\r\n", "\n");
    let lines: Vec<&str> = norm.split('\n').collect();
    let s = start.min(lines.len()).max(1);
    let e = end.max(s).min(lines.len());
    let picked = &lines[s - 1..e];
    let body = picked.join("\n");
    let text: String = if body.chars().count() > 64 * 1024 { body.chars().take(64 * 1024).collect() } else { body };
    json!({ "text": text, "filePath": abs, "fileUrl": file_url, "selection": { "start": { "line": s - 1, "character": 0 }, "end": { "line": e - 1, "character": picked.last().map(|l| l.encode_utf16().count()).unwrap_or(0) }, "isEmpty": false } })
}
