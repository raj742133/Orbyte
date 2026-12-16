//! Wire shapes for the Claude Code IDE bridge (port of `ide-bridge/protocol.ts`): MCP (JSON-RPC 2.0) over WebSocket
//! text frames. Everything that arrives here comes from a local process that only proved it read our lock file:
//! every message and tool argument is validated before it is acted on.
use serde::Deserialize;
use serde_json::{json, Map, Value};

pub const JSONRPC: &str = "2.0";
/// Large enough for a 4 MiB file proposal after JSON escaping.
pub const MAX_MESSAGE_BYTES: usize = 12 * 1024 * 1024;
pub const MAX_FILE_CHARS: usize = 4 * 1024 * 1024;
pub const SUPPORTED_PROTOCOL_VERSIONS: [&str; 4] = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

pub const RPC_PARSE_ERROR: i64 = -32700;
pub const RPC_INVALID_REQUEST: i64 = -32600;
pub const RPC_METHOD_NOT_FOUND: i64 = -32601;
pub const RPC_INVALID_PARAMS: i64 = -32602;
pub const RPC_INTERNAL: i64 = -32603;

/// A request id: a string (≤ 200) or an integer.
pub fn valid_id(v: &Value) -> bool {
    match v {
        Value::String(s) => s.chars().count() <= 200,
        Value::Number(n) => n.is_i64() || n.is_u64(),
        _ => false,
    }
}

/// `RpcIncoming` (strict): `{jsonrpc:"2.0", id?, method, params?}`.
#[derive(Debug, Clone)]
pub struct Incoming {
    pub id: Option<Value>,
    pub method: String,
    pub params: Option<Value>,
}

pub fn parse_incoming(v: &Value) -> Option<Incoming> {
    let o = v.as_object()?;
    if o.keys().any(|k| !["jsonrpc", "id", "method", "params"].contains(&k.as_str())) {
        return None;
    }
    if o.get("jsonrpc")? != JSONRPC {
        return None;
    }
    let id = match o.get("id") {
        None => None,
        Some(i) if valid_id(i) => Some(i.clone()),
        Some(_) => return None,
    };
    let method = o.get("method")?.as_str()?;
    if method.is_empty() || method.chars().count() > 200 {
        return None;
    }
    Some(Incoming { id, method: method.to_string(), params: o.get("params").cloned() })
}

/// `InitializeParams` (loose): the protocol version is all we read.
pub fn initialize_version(params: &Option<Value>) -> Option<String> {
    let p = params.as_ref()?.as_object()?;
    let v = p.get("protocolVersion")?.as_str()?;
    (v.chars().count() <= 40).then(|| v.to_string())
}

/// `ToolCallParams` (loose): name and an optional record of arguments.
pub fn tool_call(params: &Option<Value>) -> Option<(String, Map<String, Value>)> {
    let p = params.as_ref()?.as_object()?;
    let name = p.get("name")?.as_str()?;
    if name.is_empty() || name.chars().count() > 100 {
        return None;
    }
    let args = match p.get("arguments") {
        None => Map::new(),
        Some(Value::Object(m)) => m.clone(),
        Some(_) => return None,
    };
    Some((name.to_string(), args))
}

fn abs_path_ok(p: &str) -> bool {
    !p.is_empty() && p.chars().count() <= 4096 && !p.contains('\0')
}
fn tab_name_ok(t: &str) -> bool {
    !t.is_empty() && t.chars().count() <= 200
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OpenDiffArgs {
    pub old_file_path: String,
    pub new_file_path: String,
    pub new_file_contents: String,
    pub tab_name: String,
}

pub fn open_diff_args(a: &Map<String, Value>) -> Option<OpenDiffArgs> {
    let x: OpenDiffArgs = serde_json::from_value(Value::Object(a.clone())).ok()?;
    (abs_path_ok(&x.old_file_path) && abs_path_ok(&x.new_file_path) && x.new_file_contents.chars().count() <= MAX_FILE_CHARS && tab_name_ok(&x.tab_name)).then_some(x)
}

pub fn close_tab_args(a: &Map<String, Value>) -> Option<String> {
    if a.len() != 1 {
        return None;
    }
    let t = a.get("tab_name")?.as_str()?;
    tab_name_ok(t).then(|| t.to_string())
}

pub fn diagnostics_args_ok(a: &Map<String, Value>) -> bool {
    a.iter().all(|(k, v)| k == "uri" && v.as_str().map(|s| s.chars().count() <= 4200).unwrap_or(false))
}

pub fn permission_mode_args_ok(a: &Map<String, Value>) -> bool {
    a.len() == 1 && a.get("mode").and_then(Value::as_str).map(|m| !m.is_empty() && m.chars().count() <= 60).unwrap_or(false)
}

/// tools/list. Only what the CLI calls; set_permission_mode is answered but not advertised.
pub fn tools() -> Value {
    let obj = |props: Value, required: Value| {
        let mut o = json!({ "type": "object", "additionalProperties": false, "properties": props });
        if !required.is_null() {
            o["required"] = required;
        }
        o
    };
    json!([
        { "name": "openDiff", "description": "Show a proposed file change in Orbyte for the user to accept or reject.",
          "inputSchema": obj(json!({ "old_file_path": { "type": "string" }, "new_file_path": { "type": "string" }, "new_file_contents": { "type": "string" }, "tab_name": { "type": "string" } }), json!(["old_file_path", "new_file_path", "new_file_contents", "tab_name"])) },
        { "name": "close_tab", "description": "Close a diff opened with openDiff.", "inputSchema": obj(json!({ "tab_name": { "type": "string" } }), json!(["tab_name"])) },
        { "name": "closeAllDiffTabs", "description": "Close every diff this session opened.", "inputSchema": obj(json!({}), Value::Null) },
        { "name": "getDiagnostics", "description": "Language diagnostics. Orbyte reports none.", "inputSchema": obj(json!({ "uri": { "type": "string" } }), Value::Null) },
    ])
}

pub fn text(parts: &[&str]) -> Value {
    json!({ "content": parts.iter().map(|t| json!({ "type": "text", "text": t })).collect::<Vec<_>>() })
}

pub fn negotiate_version(requested: &str) -> &str {
    SUPPORTED_PROTOCOL_VERSIONS.iter().find(|v| **v == requested).copied().unwrap_or(SUPPORTED_PROTOCOL_VERSIONS[0])
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn incoming_and_args() {
        assert!(parse_incoming(&json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" })).is_some());
        assert!(parse_incoming(&json!({ "jsonrpc": "1.0", "id": 1, "method": "ping" })).is_none());
        assert!(parse_incoming(&json!({ "jsonrpc": "2.0", "id": 1, "method": "ping", "x": 1 })).is_none());
        assert!(parse_incoming(&json!({ "jsonrpc": "2.0", "id": true, "method": "ping" })).is_none());
        let m = |v: Value| v.as_object().unwrap().clone();
        assert!(open_diff_args(&m(json!({ "old_file_path": "a", "new_file_path": "a", "new_file_contents": "x", "tab_name": "t", "extra": 1 }))).is_none());
        assert!(open_diff_args(&m(json!({ "old_file_path": "a", "new_file_path": "a", "new_file_contents": "x", "tab_name": "t" }))).is_some());
        assert!(close_tab_args(&m(json!({ "tab_name": 5 }))).is_none());
        assert!(!diagnostics_args_ok(&m(json!({ "uri": 1 }))));
        assert!(diagnostics_args_ok(&m(json!({}))));
        assert_eq!(negotiate_version("1999-01-01"), "2025-11-25");
        assert_eq!(negotiate_version("2025-06-18"), "2025-06-18");
    }
}
