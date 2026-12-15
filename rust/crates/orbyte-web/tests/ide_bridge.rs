//! Claude Code IDE bridge (port of tests/integration/ide-bridge.test.ts): a fake MCP client over a real loopback
//! WebSocket drives the server the way claude.exe does.
use futures::{SinkExt, StreamExt};
use futures::FutureExt;
use orbyte_web::ide::lock_file::lock_path;
use orbyte_web::ide::server::{selection_params, BridgeOptions, IdeBridge, IdeStatus, AUTH_HEADER};
use orbyte_web::ide::{locate_for_diff, plain};
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::Message;

struct Rig {
    bridge: Arc<IdeBridge>,
    port: u16,
    token: String,
    lock_dir: PathBuf,
    root: PathBuf,
    diffs: Arc<Mutex<Vec<Value>>>,
    statuses: Arc<Mutex<Vec<IdeStatus>>>,
    _tmp: tempfile::TempDir,
}

async fn rig() -> Rig {
    let tmp = tempfile::tempdir().unwrap();
    let base = plain(&std::fs::canonicalize(tmp.path()).unwrap());
    let ws = base.join("ws");
    std::fs::create_dir(&ws).unwrap();
    std::fs::write(ws.join("a.txt"), "one\ntwo\nthree\nfour\nfive\n").unwrap();
    let lock_dir = base.join("claude").join("ide");
    let diffs: Arc<Mutex<Vec<Value>>> = Arc::default();
    let statuses: Arc<Mutex<Vec<IdeStatus>>> = Arc::default();
    let roots: HashMap<String, PathBuf> = [("default".to_string(), ws.clone())].into();
    let (d2, s2, w2) = (diffs.clone(), statuses.clone(), ws.clone());
    let bridge = IdeBridge::new(BridgeOptions {
        lock_dir: lock_dir.clone(),
        ledger_file: base.join("ledger.json"),
        version: "9.9.9".into(),
        workspace_folders: Arc::new(move || vec![w2.to_string_lossy().into_owned()]),
        locate: Arc::new(move |abs| {
            let roots = roots.clone();
            async move { locate_for_diff(&abs, &roots) }.boxed()
        }),
        on_diff: Arc::new(move |e| d2.lock().push(e)),
        on_status: Arc::new(move |s| s2.lock().push(s)),
        refresh: Duration::from_secs(3),
    });
    let port = bridge.start().await.unwrap();
    let lock: Value = serde_json::from_slice(&std::fs::read(lock_path(&lock_dir, port)).unwrap()).unwrap();
    let token = lock["authToken"].as_str().unwrap().to_string();
    Rig { bridge, port, token, lock_dir, root: ws, diffs, statuses, _tmp: tmp }
}

/// Upgrade outcome: Ok(()) or the HTTP status the server refused with.
async fn try_connect(port: u16, headers: &[(&str, &str)], protocols: Option<&str>) -> Result<(), u16> {
    let mut req = format!("ws://127.0.0.1:{port}").into_client_request().unwrap();
    for (k, v) in headers {
        req.headers_mut().insert(tokio_tungstenite::tungstenite::http::HeaderName::from_bytes(k.as_bytes()).unwrap(), HeaderValue::from_str(v).unwrap());
    }
    if let Some(p) = protocols {
        req.headers_mut().insert("sec-websocket-protocol", HeaderValue::from_str(p).unwrap());
    }
    match tokio_tungstenite::connect_async(req).await {
        Ok(_) => Ok(()),
        Err(tokio_tungstenite::tungstenite::Error::Http(r)) => Err(r.status().as_u16()),
        Err(_) => Err(0),
    }
}

struct Client {
    out: tokio::sync::mpsc::UnboundedSender<Message>,
    msgs: Arc<Mutex<Vec<Value>>>,
    closed: Arc<Mutex<Option<u16>>>,
    next: Mutex<i64>,
}

impl Client {
    async fn connect(r: &Rig) -> Client {
        let mut req = format!("ws://127.0.0.1:{}", r.port).into_client_request().unwrap();
        req.headers_mut().insert(AUTH_HEADER, HeaderValue::from_str(&r.token).unwrap());
        req.headers_mut().insert("sec-websocket-protocol", HeaderValue::from_static("mcp"));
        let (ws, _) = tokio_tungstenite::connect_async(req).await.unwrap();
        let (mut sink, mut stream) = ws.split();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Message>();
        tokio::spawn(async move {
            while let Some(m) = rx.recv().await {
                if sink.send(m).await.is_err() {
                    break;
                }
            }
        });
        let msgs: Arc<Mutex<Vec<Value>>> = Arc::default();
        let closed: Arc<Mutex<Option<u16>>> = Arc::default();
        let (m2, c2) = (msgs.clone(), closed.clone());
        tokio::spawn(async move {
            while let Some(Ok(m)) = stream.next().await {
                match m {
                    Message::Text(t) => m2.lock().push(serde_json::from_str(t.as_str()).unwrap()),
                    Message::Close(f) => {
                        *c2.lock() = Some(f.map(|f| u16::from(f.code)).unwrap_or(0));
                        break;
                    }
                    _ => {}
                }
            }
            if c2.lock().is_none() {
                *c2.lock() = Some(0);
            }
        });
        Client { out: tx, msgs, closed, next: Mutex::new(0) }
    }
    fn raw(&self, s: &str) {
        self.out.send(Message::Text(s.to_string().into())).unwrap();
    }
    fn notify(&self, method: &str, params: Value) {
        self.raw(&json!({ "jsonrpc": "2.0", "method": method, "params": params }).to_string());
    }
    fn send_request(&self, method: &str, params: Value) -> i64 {
        let id = {
            let mut n = self.next.lock();
            *n += 1;
            *n
        };
        self.raw(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }).to_string());
        id
    }
    async fn response(&self, id: i64) -> Value {
        until(|| self.msgs.lock().iter().any(|m| m["id"] == id)).await;
        self.msgs.lock().iter().find(|m| m["id"] == id).cloned().unwrap()
    }
    async fn request(&self, method: &str, params: Value) -> Value {
        let id = self.send_request(method, params);
        self.response(id).await
    }
    async fn init(&self) -> Value {
        let r = self.request("initialize", json!({ "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "fake-claude", "version": "0" } })).await;
        self.notify("notifications/initialized", Value::Null);
        self.notify("ide_connected", json!({ "pid": 4242 }));
        r
    }
    fn notes(&self) -> Vec<Value> {
        self.msgs.lock().iter().filter(|m| m.get("method").is_some()).cloned().collect()
    }
    fn loose(&self) -> Vec<Value> {
        self.msgs.lock().iter().filter(|m| m.get("method").is_none() && m["id"].is_null()).cloned().collect()
    }
}

async fn until(cond: impl Fn() -> bool) {
    let t = Instant::now();
    while !cond() {
        assert!(t.elapsed() < Duration::from_secs(5), "timed out");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}
fn texts(m: &Value) -> Vec<String> {
    m["result"]["content"].as_array().map(|a| a.iter().map(|c| c["text"].as_str().unwrap_or("").to_string()).collect()).unwrap_or_default()
}
fn code(m: &Value) -> i64 {
    m["error"]["code"].as_i64().unwrap_or(0)
}

#[tokio::test]
async fn writes_a_usable_lock_file_and_removes_it_on_stop() {
    let r = rig().await;
    let lock: Value = serde_json::from_slice(&std::fs::read(lock_path(&r.lock_dir, r.port)).unwrap()).unwrap();
    assert_eq!(lock["workspaceFolders"], json!([r.root.to_string_lossy()]));
    assert_eq!(lock["pid"], std::process::id());
    assert_eq!(lock["ideName"], "Orbyte");
    assert_eq!(lock["transport"], "ws");
    assert_eq!(lock["runningInWindows"], cfg!(windows));
    assert!(regex::Regex::new("^[0-9a-f]{64}$").unwrap().is_match(lock["authToken"].as_str().unwrap()));
    assert_eq!(r.bridge.terminal_env(), vec![("CLAUDE_CODE_SSE_PORT".to_string(), r.port.to_string())]);
    r.bridge.stop().await;
    assert!(!lock_path(&r.lock_dir, r.port).exists());
    assert!(r.bridge.terminal_env().is_empty());
}

#[tokio::test]
async fn refuses_bad_tokens_protocols_origins_and_hosts() {
    let r = rig().await;
    let p = r.port;
    let bad = "b".repeat(64);
    assert_eq!(try_connect(p, &[], Some("mcp")).await, Err(401));
    assert_eq!(try_connect(p, &[(AUTH_HEADER, &bad)], Some("mcp")).await, Err(401));
    assert_eq!(try_connect(p, &[(AUTH_HEADER, &r.token[..63])], Some("mcp")).await, Err(401));
    assert_eq!(try_connect(p, &[(AUTH_HEADER, &r.token)], None).await, Err(400));
    assert_eq!(try_connect(p, &[(AUTH_HEADER, &r.token)], Some("other")).await, Err(400));
    let origin = format!("http://127.0.0.1:{p}");
    assert_eq!(try_connect(p, &[(AUTH_HEADER, &r.token), ("origin", &origin)], Some("mcp")).await, Err(403));
    let host = format!("evil.example:{p}");
    assert_eq!(try_connect(p, &[(AUTH_HEADER, &r.token), ("host", &host)], Some("mcp")).await, Err(403));
    assert_eq!(try_connect(p, &[(AUTH_HEADER, &r.token)], Some("mcp")).await, Ok(()));
    r.bridge.stop().await;
}

#[tokio::test]
async fn closes_on_a_binary_frame() {
    let r = rig().await;
    let c = Client::connect(&r).await;
    c.out.send(Message::Binary(vec![1u8, 2, 3].into())).unwrap();
    until(|| c.closed.lock().is_some()).await;
    assert_eq!(*c.closed.lock(), Some(1003));
    r.bridge.stop().await;
}

#[tokio::test]
async fn initialize_tools_ping_and_status() {
    let r = rig().await;
    let c = Client::connect(&r).await;
    let res = c.init().await;
    assert_eq!(res["result"], json!({ "protocolVersion": "2025-06-18", "capabilities": { "tools": { "listChanged": false } }, "serverInfo": { "name": "Orbyte", "version": "9.9.9" } }));
    until(|| r.bridge.status().clients == 1).await;
    assert_eq!(r.statuses.lock().last().unwrap().clients, 1);
    let tools = c.request("tools/list", Value::Null).await;
    let names: Vec<&str> = tools["result"]["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
    assert_eq!(names, vec!["openDiff", "close_tab", "closeAllDiffTabs", "getDiagnostics"]);
    assert_eq!(c.request("ping", Value::Null).await["result"], json!({}));
    assert_eq!(texts(&c.request("tools/call", json!({ "name": "getDiagnostics", "arguments": {} })).await), vec!["[]"]);
    assert_eq!(c.request("initialize", json!({ "protocolVersion": "1999-01-01" })).await["result"]["protocolVersion"], "2025-11-25");
    c.out.send(Message::Close(None)).unwrap();
    until(|| r.bridge.status().clients == 0).await;
    r.bridge.stop().await;
}

#[tokio::test]
async fn rejects_malformed_messages_and_arguments() {
    let r = rig().await;
    let c = Client::connect(&r).await;
    c.init().await;
    c.raw("{not json");
    c.raw(&json!([{ "jsonrpc": "2.0", "id": 99, "method": "ping" }]).to_string());
    c.raw(&json!({ "jsonrpc": "1.0", "id": 98, "method": "ping" }).to_string());
    until(|| c.loose().len() == 3).await;
    assert_eq!(c.loose().iter().map(code).collect::<Vec<_>>(), vec![-32700, -32600, -32600]);
    assert_eq!(code(&c.request("nope/method", Value::Null).await), -32601);
    assert_eq!(code(&c.request("initialize", json!({ "protocolVersion": 5 })).await), -32602);
    assert_eq!(code(&c.request("tools/call", json!({ "name": "unknownTool", "arguments": {} })).await), -32602);
    assert_eq!(code(&c.request("tools/call", json!({ "name": "openDiff", "arguments": { "old_file_path": "x" } })).await), -32602);
    assert_eq!(code(&c.request("tools/call", json!({ "name": "openDiff", "arguments": { "old_file_path": "a", "new_file_path": "a", "new_file_contents": "x", "tab_name": "t", "extra": 1 } })).await), -32602);
    assert_eq!(code(&c.request("tools/call", json!({ "name": "close_tab", "arguments": { "tab_name": 5 } })).await), -32602);
    assert_eq!(code(&c.request("tools/call", json!({ "name": "getDiagnostics", "arguments": { "uri": 1 } })).await), -32602);
    assert_eq!(code(&c.request("tools/call", json!({ "name": "closeAllDiffTabs", "arguments": { "x": 1 } })).await), -32602);
    assert!(r.diffs.lock().is_empty());
    r.bridge.stop().await;
}

#[tokio::test]
async fn open_diff_outside_workspace_git_or_two_paths_is_refused() {
    let r = rig().await;
    let c = Client::connect(&r).await;
    c.init().await;
    let p = |x: PathBuf| x.to_string_lossy().into_owned();
    for (a, b) in [
        (p(r.root.join("..").join("outside.txt")), None),
        ("relative.txt".to_string(), None),
        (p(r.root.join(".git").join("config")), None),
        (p(r.root.join("a.txt")), Some(p(r.root.join("b.txt")))),
    ] {
        let b = b.unwrap_or_else(|| a.clone());
        let m = c.request("tools/call", json!({ "name": "openDiff", "arguments": { "old_file_path": a, "new_file_path": b, "new_file_contents": "x", "tab_name": "t" } })).await;
        assert_eq!(code(&m), -32602, "{a}");
    }
    assert!(r.diffs.lock().is_empty());
    r.bridge.stop().await;
}

const PROPOSED: &str = "one\nTWO\nthree\nfour\nFIVE\n";
const TAB: &str = "✻ [Claude Code] a.txt (abc123) ⧉";

async fn opened() -> (Rig, Client, i64, String) {
    let r = rig().await;
    let c = Client::connect(&r).await;
    c.init().await;
    let abs = r.root.join("a.txt").to_string_lossy().into_owned();
    let rid = c.send_request("tools/call", json!({ "name": "openDiff", "arguments": { "old_file_path": abs, "new_file_path": abs, "new_file_contents": PROPOSED, "tab_name": TAB } }));
    until(|| r.diffs.lock().len() == 1).await;
    let ev = r.diffs.lock()[0].clone();
    assert_eq!(ev["kind"], "open");
    assert_eq!(ev["diff"]["projectId"], "default");
    assert_eq!(ev["diff"]["path"], "a.txt");
    assert_eq!(ev["diff"]["isNew"], false);
    let id = ev["diff"]["id"].as_str().unwrap().to_string();
    (r, c, rid, id)
}

#[tokio::test]
async fn accept_answers_file_saved_and_does_not_write() {
    let (r, c, rid, id) = opened().await;
    assert_eq!(r.bridge.pending().iter().map(|d| d.id.clone()).collect::<Vec<_>>(), vec![id.clone()]);
    let p = r.bridge.preview(&id).unwrap();
    assert_eq!((p.path.as_str(), p.base.as_deref(), p.proposed.as_str()), ("a.txt", Some("one\ntwo\nthree\nfour\nfive\n"), PROPOSED));
    r.bridge.decide(&id, true, None).unwrap();
    assert_eq!(texts(&c.response(rid).await), vec!["FILE_SAVED", PROPOSED]);
    assert_eq!(std::fs::read_to_string(r.root.join("a.txt")).unwrap(), "one\ntwo\nthree\nfour\nfive\n");
    assert_eq!(*r.diffs.lock().last().unwrap(), json!({ "kind": "close", "id": id, "projectId": "default" }));
    assert!(r.bridge.pending().is_empty());
    assert!(r.bridge.decide(&id, true, None).unwrap_err().message.contains("no longer waiting"));
    r.bridge.stop().await;
}

#[tokio::test]
async fn accept_with_some_blocks_keeps_only_those() {
    let (r, c, rid, id) = opened().await;
    r.bridge.decide(&id, true, Some(&[1])).unwrap();
    assert_eq!(texts(&c.response(rid).await), vec!["FILE_SAVED", "one\ntwo\nthree\nfour\nFIVE\n"]);
    assert!(r.bridge.decide(&id, true, Some(&[0])).is_err());
    r.bridge.stop().await;
}

#[tokio::test]
async fn keep_must_name_an_existing_block() {
    let (r, _c, _rid, id) = opened().await;
    assert!(r.bridge.decide(&id, true, Some(&[7])).unwrap_err().message.contains("at least one"));
    assert_eq!(r.bridge.pending().len(), 1);
    r.bridge.stop().await;
}

#[tokio::test]
async fn reject_answers_diff_rejected() {
    let (r, c, rid, id) = opened().await;
    r.bridge.decide(&id, false, None).unwrap();
    assert_eq!(texts(&c.response(rid).await), vec!["DIFF_REJECTED"]);
    r.bridge.stop().await;
}

#[tokio::test]
async fn close_tab_from_the_cli_answers_tab_closed() {
    let (r, c, rid, id) = opened().await;
    let closed = c.request("tools/call", json!({ "name": "close_tab", "arguments": { "tab_name": TAB } })).await;
    assert_eq!(texts(&closed), vec!["TAB_CLOSED"]);
    assert_eq!(texts(&c.response(rid).await), vec!["TAB_CLOSED"]);
    assert_eq!(*r.diffs.lock().last().unwrap(), json!({ "kind": "close", "id": id, "projectId": "default" }));
    r.bridge.stop().await;
}

#[tokio::test]
async fn close_all_and_disconnect_drop_pending_reviews() {
    let (r, c, rid, _id) = opened().await;
    assert_eq!(texts(&c.request("tools/call", json!({ "name": "closeAllDiffTabs", "arguments": {} })).await), vec!["CLOSED_1_DIFF_TABS"]);
    assert_eq!(texts(&c.response(rid).await), vec!["TAB_CLOSED"]);
    let abs = r.root.join("new.txt").to_string_lossy().into_owned();
    c.send_request("tools/call", json!({ "name": "openDiff", "arguments": { "old_file_path": abs, "new_file_path": abs, "new_file_contents": "hi\n", "tab_name": "n" } }));
    until(|| r.bridge.pending().len() == 1).await;
    assert_eq!((r.bridge.pending()[0].path.as_str(), r.bridge.pending()[0].is_new), ("new.txt", true));
    c.out.send(Message::Close(None)).unwrap();
    until(|| r.bridge.pending().is_empty()).await;
    assert_eq!(r.diffs.lock().last().unwrap()["kind"], "close");
    r.bridge.stop().await;
}

#[tokio::test]
async fn notifications_go_only_to_initialized_clients() {
    let r = rig().await;
    let early = Client::connect(&r).await;
    let c = Client::connect(&r).await;
    c.init().await;
    until(|| r.bridge.status().clients == 1).await;
    let abs = r.root.join("a.txt").to_string_lossy().into_owned();
    let content = std::fs::read_to_string(&abs).unwrap();
    assert_eq!(r.bridge.selection_changed(selection_params(&abs, &content, Some(2), Some(3))), 1);
    assert_eq!(r.bridge.at_mentioned(json!({ "filePath": abs, "lineStart": 1, "lineEnd": 2 })), 1);
    until(|| c.notes().len() == 2).await;
    let n = c.notes();
    assert_eq!(n[0]["method"], "selection_changed");
    assert_eq!(n[0]["params"]["text"], "two\nthree");
    assert_eq!(n[0]["params"]["filePath"], abs);
    assert!(n[0]["params"]["fileUrl"].as_str().unwrap().starts_with("file://"));
    assert_eq!(n[0]["params"]["selection"], json!({ "start": { "line": 1, "character": 0 }, "end": { "line": 2, "character": 5 }, "isEmpty": false }));
    assert_eq!(n[1], json!({ "jsonrpc": "2.0", "method": "at_mentioned", "params": { "filePath": abs, "lineStart": 1, "lineEnd": 2 } }));
    assert!(early.notes().is_empty());
    assert_eq!(selection_params(&abs, "x", None, None)["selection"]["isEmpty"], true);
    r.bridge.stop().await;
}
