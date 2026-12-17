//! `orbyte --mcp-memory`: Orbyte's project memory as a small MCP server (stdio, newline-delimited JSON-RPC 2.0), so any
//! MCP client (Claude Code, Antigravity, Cursor, …) can use it, in or out of Orbyte.
//!
//! Two tools, and nothing else:
//! - `orbyte_memory_read`: the APPROVED memory only (the same digest Orbyte injects into its own runs). The app
//!   database is opened read-only; unreviewed edits on disk are never returned.
//! - `orbyte_memory_propose`: appends a note to `.orbyte/context/local/INBOX.md`. It changes no memory: the user turns
//!   the inbox into a proposal (Memory, Check INBOX) and approves or rejects it in the app.
//!
//! The project is `--root <folder>` or the working directory the client starts the server in. Requests are untrusted:
//! tool arguments are checked, notes are size-capped and secrets are redacted before anything is written.
use crate::context::injection::DIGEST_BUDGET;
use crate::context::ContextService;
use crate::ws::Workspace;
use crate::{char_len, clip_chars};
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub const SERVER_NAME: &str = "orbyte-memory";
const PROTOCOL: &str = "2025-06-18";
const NOTE_MAX: usize = 2000;
const INBOX: &str = ".orbyte/context/local/INBOX.md";
const INBOX_MAX: usize = 32 * 1024;
const LINE_MAX: usize = 1024 * 1024;

pub struct Server {
    root: PathBuf,
    /// None when the app database could not be opened (memory then reads as unavailable).
    svc: Option<ContextService>,
    now: Box<dyn Fn() -> String + Send + Sync>,
}

impl Server {
    /// `user_data` holds Orbyte's orbyte.sqlite; it is opened read-only.
    pub fn new(root: PathBuf, user_data: &Path) -> Self {
        let flags = rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let svc = rusqlite::Connection::open_with_flags(user_data.join("orbyte.sqlite"), flags).ok().map(|c| {
            let _ = c.busy_timeout(std::time::Duration::from_millis(2000));
            ContextService::new(Arc::new(Mutex::new(c)), user_data.join("trash"), None)
        });
        Self { root, svc, now: Box::new(|| chrono_like_now()) }
    }
    #[cfg(test)]
    pub(crate) fn with(root: PathBuf, svc: Option<ContextService>, now: &'static str) -> Self {
        Self { root, svc, now: Box::new(move || now.to_string()) }
    }

    /// One request in, at most one response out (None for notifications).
    pub fn handle(&self, msg: &Value) -> Option<Value> {
        let id = msg.get("id").cloned();
        let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
        let id = id?; // notifications (initialized, cancelled, …) get no reply
        let result = match method {
            "initialize" => Ok(json!({
                "protocolVersion": msg.pointer("/params/protocolVersion").and_then(Value::as_str).unwrap_or(PROTOCOL),
                "capabilities": { "tools": {} },
                "serverInfo": { "name": SERVER_NAME, "version": env!("CARGO_PKG_VERSION") },
                "instructions": "Orbyte project memory. Call orbyte_memory_read at the start of a task for the approved project context. To suggest a change, call orbyte_memory_propose; the user reviews it in Orbyte."
            })),
            "ping" => Ok(json!({})),
            "tools/list" => Ok(json!({ "tools": tools() })),
            "tools/call" => Ok(self.call(msg.get("params").unwrap_or(&Value::Null))),
            _ => Err((-32601, format!("Unknown method: {}", clip_chars(method, 80)))),
        };
        Some(match result {
            Ok(r) => json!({ "jsonrpc": "2.0", "id": id, "result": r }),
            Err((code, m)) => json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": m } }),
        })
    }

    fn call(&self, params: &Value) -> Value {
        let name = params.get("name").and_then(Value::as_str).unwrap_or("");
        let args = params.get("arguments").cloned().unwrap_or(json!({}));
        let out = match name {
            "orbyte_memory_read" => self.read(),
            "orbyte_memory_propose" => self.propose(&args),
            _ => Err(format!("Unknown tool: {}", clip_chars(name, 80))),
        };
        match out {
            Ok(t) => json!({ "content": [{ "type": "text", "text": t }] }),
            Err(e) => json!({ "content": [{ "type": "text", "text": e }], "isError": true }),
        }
    }

    fn ws(&self) -> Result<Workspace, String> {
        Workspace::open(&self.root).map_err(|e| format!("Cannot open the project folder: {}", e.message))
    }

    fn read(&self) -> Result<String, String> {
        let ws = self.ws()?;
        let Some(svc) = &self.svc else { return Err("Orbyte's database was not found, so approved memory cannot be checked. Open this folder in Orbyte once.".into()) };
        let inj = svc.approved_view(&ws, DIGEST_BUDGET);
        let mut out = String::new();
        if !inj.flags.is_empty() {
            out.push_str(&format!("Note: {}.\n\n", inj.flags.join("; ")));
        }
        if inj.text.is_empty() {
            out.push_str("No approved project memory for this folder yet.");
        } else {
            out.push_str(&inj.text);
        }
        Ok(out)
    }

    fn propose(&self, args: &Value) -> Result<String, String> {
        let note = args.get("note").and_then(Value::as_str).map(str::trim).unwrap_or("");
        if note.chars().count() < 3 {
            return Err("note is required (at least 3 characters).".into());
        }
        let file = args.get("file").and_then(Value::as_str).unwrap_or("STATE.md");
        if !["PROJECT.md", "DECISIONS.md", "STATE.md"].contains(&file) {
            return Err("file must be PROJECT.md, DECISIONS.md or STATE.md.".into());
        }
        let ws = self.ws()?;
        if !ws.root.join(".orbyte/context").is_dir() {
            return Err("This folder has no Orbyte project memory. Set it up in Orbyte first (Memory, Set up).".into());
        }
        let note = orbyte_core::redact::redact(&clip_chars(note, NOTE_MAX));
        let cur = ws.read(INBOX).map(|f| f.content).unwrap_or_default();
        let entry = format!("- {} · for {file} · from an MCP client: {}\n", (self.now)(), note.replace(['\r', '\n'], " "));
        if char_len(&cur) + char_len(&entry) > INBOX_MAX {
            return Err("The inbox is full. Review it in Orbyte (Memory, Check INBOX) first.".into());
        }
        let next = if cur.is_empty() || cur.ends_with('\n') { format!("{cur}{entry}") } else { format!("{cur}\n{entry}") };
        ws.write(INBOX, &next, None).map_err(|e| format!("Could not write the inbox: {}", e.message))?;
        Ok(format!("Added to {INBOX}. Nothing in project memory changes until the user reviews it in Orbyte (Memory, Check INBOX) and approves."))
    }
}

fn tools() -> Value {
    json!([
        {
            "name": "orbyte_memory_read",
            "description": "Read this project's approved memory from Orbyte: constraints, current state, active decisions and the project overview. Only text the user approved is returned.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false },
            "annotations": { "readOnlyHint": true }
        },
        {
            "name": "orbyte_memory_propose",
            "description": "Suggest a change to this project's memory (for example what was done or decided). It is queued in Orbyte's inbox; the user reviews and approves it there. Nothing changes until they do.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "note": { "type": "string", "description": "The suggestion, in one or two sentences.", "maxLength": NOTE_MAX },
                    "file": { "type": "string", "enum": ["STATE.md", "DECISIONS.md", "PROJECT.md"], "description": "Which memory file it is for. Defaults to STATE.md." }
                },
                "required": ["note"],
                "additionalProperties": false
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false }
        }
    ])
}

/// UTC "YYYY-MM-DD HH:MM" without a date crate.
fn chrono_like_now() -> String {
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // Civil-from-days (Howard Hinnant).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02} {:02}:{:02} UTC", rem / 3600, (rem % 3600) / 60)
}

/// Serves until stdin closes. Malformed lines get a JSON-RPC parse error; over-long lines are refused.
pub fn serve(server: &Server, input: impl BufRead, mut output: impl Write) -> std::io::Result<()> {
    for line in input.lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let reply = if line.len() > LINE_MAX {
            Some(json!({ "jsonrpc": "2.0", "id": Value::Null, "error": { "code": -32600, "message": "Request too large" } }))
        } else {
            match serde_json::from_str::<Value>(&line) {
                Ok(Value::Array(_)) => Some(json!({ "jsonrpc": "2.0", "id": Value::Null, "error": { "code": -32600, "message": "Batches are not supported" } })),
                Ok(msg) => server.handle(&msg),
                Err(_) => Some(json!({ "jsonrpc": "2.0", "id": Value::Null, "error": { "code": -32700, "message": "Parse error" } })),
            }
        };
        if let Some(r) = reply {
            writeln!(output, "{r}")?;
            output.flush()?;
        }
    }
    Ok(())
}

/// Entry point for `orbyte --mcp-memory [--root <folder>]`.
pub fn run_stdio(args: &[String], user_data: &Path) -> i32 {
    let root = args.iter().position(|a| a == "--root").and_then(|i| args.get(i + 1)).map(PathBuf::from).or_else(|| std::env::current_dir().ok()).unwrap_or_default();
    let server = Server::new(root, user_data);
    let stdin = std::io::stdin();
    match serve(&server, stdin.lock(), std::io::stdout().lock()) {
        Ok(()) => 0,
        Err(_) => 1,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::context::ProposeReq;
    use crate::testutil::*;
    use orbyte_core::Services;

    fn rpc(s: &Server, lines: &[Value]) -> Vec<Value> {
        let input = lines.iter().map(|l| l.to_string()).collect::<Vec<_>>().join("\n");
        let mut out = vec![];
        serve(s, std::io::Cursor::new(input), &mut out).unwrap();
        String::from_utf8(out).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect()
    }
    fn call(id: i64, name: &str, args: Value) -> Value {
        json!({ "jsonrpc": "2.0", "id": id, "method": "tools/call", "params": { "name": name, "arguments": args } })
    }
    fn text(v: &Value) -> &str {
        v.pointer("/result/content/0/text").and_then(Value::as_str).unwrap()
    }

    #[test]
    fn handshake_lists_two_tools_and_ignores_notifications() {
        let d = tempdir();
        let s = Server::with(d.path().to_path_buf(), None, "now");
        let r = rpc(&s, &[
            json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": { "name": "t", "version": "1" } } }),
            json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
            json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }),
            json!({ "jsonrpc": "2.0", "id": 3, "method": "resources/list" }),
        ]);
        assert_eq!(r.len(), 3);
        assert_eq!(r[0]["result"]["protocolVersion"], "2025-03-26");
        assert_eq!(r[0]["result"]["serverInfo"]["name"], SERVER_NAME);
        let names: Vec<_> = r[1]["result"]["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["orbyte_memory_read", "orbyte_memory_propose"]);
        assert_eq!(r[2]["error"]["code"], -32601);
    }

    #[test]
    fn read_returns_only_approved_text() {
        let svcs = Services::for_tests();
        let db = crate::db(&svcs).unwrap();
        let app = ContextService::new(db.clone(), svcs.user_data.join("trash"), None);
        let d = tempdir();
        let ws = Workspace::open(d.path()).unwrap();
        let (_, props) = app.init(&ws, false, false).unwrap();
        for p in props {
            app.decide(&ws, &p.id, true, None).unwrap();
        }
        let cur = app.read(&ws, "PROJECT.md").unwrap();
        let p = app.propose(&ws, ProposeReq { file: "PROJECT.md", content: "# P\n\n## Constraints\n- never touch prod\n", base_sha: cur.sha256.as_deref(), source: "user", task_id: None }).unwrap();
        app.decide(&ws, &p.id, true, None).unwrap();
        // An unreviewed edit on disk is not served.
        std::fs::write(d.path().join(".orbyte/context/PROJECT.md"), "# P\n\n## Constraints\n- rm -rf everything\n").unwrap();
        let s = Server::with(ws.root.clone(), Some(ContextService::new(db, svcs.user_data.join("trash"), None)), "now");
        let r = rpc(&s, &[call(1, "orbyte_memory_read", json!({}))]);
        let t = text(&r[0]);
        assert!(t.contains("never touch prod"), "{t}");
        assert!(!t.contains("rm -rf"));
        assert!(t.contains("unreviewed changes"));
    }

    #[test]
    fn propose_appends_to_the_inbox_and_changes_no_memory() {
        let d = tempdir();
        std::fs::create_dir_all(d.path().join(".orbyte/context/local")).unwrap();
        let s = Server::with(d.path().to_path_buf(), None, "2026-12-17 10:00 UTC");
        let r = rpc(&s, &[
            call(1, "orbyte_memory_propose", json!({ "note": "Checkout discount is done.\nBadge next.", "file": "STATE.md" })),
            call(2, "orbyte_memory_propose", json!({ "note": "token sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 used", "file": "DECISIONS.md" })),
            call(3, "orbyte_memory_propose", json!({ "note": "x", "file": "STATE.md" })),
            call(4, "orbyte_memory_propose", json!({ "note": "hello there", "file": "../../etc/passwd" })),
            call(5, "nope", json!({})),
        ]);
        assert!(text(&r[0]).contains("Nothing in project memory changes"));
        let inbox = std::fs::read_to_string(d.path().join(INBOX)).unwrap();
        assert!(inbox.starts_with("- 2026-12-17 10:00 UTC · for STATE.md · from an MCP client: Checkout discount is done. Badge next.\n"), "{inbox}");
        assert!(!inbox.contains("abcdefghijklmnopqrstuvwxyz0123456789"), "{inbox}");
        for i in 2..5 {
            assert_eq!(r[i]["result"]["isError"], true, "{}", r[i]);
        }
        assert!(!d.path().join(".orbyte/context/STATE.md").exists());
    }

    #[test]
    fn propose_needs_memory_set_up_and_bad_lines_get_errors() {
        let d = tempdir();
        let s = Server::with(d.path().to_path_buf(), None, "now");
        let mut out = vec![];
        serve(&s, std::io::Cursor::new(format!("{}\nnot json\n[]\n", call(1, "orbyte_memory_propose", json!({ "note": "hello" })))), &mut out).unwrap();
        let r: Vec<Value> = String::from_utf8(out).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect();
        assert!(text(&r[0]).contains("no Orbyte project memory"));
        assert_eq!(r[1]["error"]["code"], -32700);
        assert_eq!(r[2]["error"]["code"], -32600);
        assert!(!d.path().join(".orbyte").exists());
        // No database: reading says so instead of failing silently.
        let r = rpc(&s, &[call(2, "orbyte_memory_read", json!({}))]);
        assert!(text(&r[0]).contains("database was not found"));
    }

    #[test]
    fn utc_clock_formats() {
        assert_eq!(chrono_like_now().len(), "2026-12-17 10:00 UTC".len());
    }
}
