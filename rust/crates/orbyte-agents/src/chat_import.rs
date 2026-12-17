//! "Import chat": checks a file made by "Export chat" (on this or another PC) and turns it into the events of a new
//! chat in the open folder. The file is untrusted: every field is checked and bounded, payloads must be JSON objects,
//! summaries and payloads are redacted again on insert, and nothing in it runs. Native CLI session ids are dropped
//! (they only exist on the PC that made them), so the next turn replays the conversation instead of resuming. Patch
//! artifacts are left out: they describe files on the other PC, and undo there means nothing here.
use orbyte_core::{AppError, AppResult};
use serde_json::{Map, Value};

pub const MAX_EVENTS: usize = 5000;
const MAX_PAYLOAD: usize = 200_000;
/// Bookkeeping the new chat makes for itself, or that only makes sense on the source PC.
const SKIP: &[&str] = &["task.created", "task.status", "checkpoint.not-persisted", "task.undone"];
const DROP_KEYS: &[&str] = &["conversationId", "nativeSession"];

pub struct Plan {
    pub prompt: Option<String>,
    pub title: String,
    pub from_id: String,
    pub count: usize,
    pub events: Vec<(String, String, Value)>,
}

fn bad(m: &str) -> AppError {
    AppError::validation(format!("That file is not a chat export: {m}"))
}

fn valid_kind(k: &str) -> bool {
    (1..=64).contains(&k.len()) && k.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'.' || b == b'-' || b == b'_')
}

pub fn plan(data: &Value) -> AppResult<Plan> {
    let o = data.as_object().ok_or_else(|| bad("not a JSON object"))?;
    if o.get("schemaVersion").and_then(Value::as_i64) != Some(crate::agent::recorder::EVENT_SCHEMA_VERSION) {
        return Err(bad("unknown version"));
    }
    let task = o.get("task").and_then(Value::as_object).ok_or_else(|| bad("no task"))?;
    let from_id = task.get("id").and_then(Value::as_str).filter(|s| (1..=100).contains(&s.len())).ok_or_else(|| bad("no task id"))?.to_string();
    let events = o.get("events").and_then(Value::as_array).ok_or_else(|| bad("no events"))?;
    if events.len() > MAX_EVENTS {
        return Err(bad("too many events"));
    }
    let mut prompt = None;
    let mut out = vec![];
    for e in events {
        let e = e.as_object().ok_or_else(|| bad("an event is not an object"))?;
        let kind = e.get("type").and_then(Value::as_str).filter(|k| valid_kind(k)).ok_or_else(|| bad("an event has no valid type"))?;
        let summary = e.get("summary").and_then(Value::as_str).ok_or_else(|| bad("an event has no summary"))?;
        let raw = e.get("redactedPayloadJson").and_then(Value::as_str).unwrap_or("{}");
        if raw.len() > MAX_PAYLOAD {
            return Err(bad("an event payload is too large"));
        }
        let mut payload: Map<String, Value> = serde_json::from_str::<Value>(raw).ok().and_then(|v| v.as_object().cloned()).ok_or_else(|| bad("an event payload is not an object"))?;
        if kind == "task.created" && prompt.is_none() {
            prompt = payload.get("prompt").and_then(Value::as_str).map(|p| p.chars().take(20_000).collect());
        }
        if SKIP.contains(&kind) {
            continue;
        }
        for k in DROP_KEYS {
            payload.remove(*k);
        }
        out.push((kind.to_string(), summary.chars().take(500).collect(), Value::Object(payload)));
    }
    let title = task.get("title").and_then(Value::as_str).map(str::trim).filter(|t| !t.is_empty()).unwrap_or("Imported chat").chars().take(100).collect::<String>();
    Ok(Plan { prompt, title: format!("{title} (imported)"), from_id, count: out.len(), events: out })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn ev(t: &str, p: Value) -> Value {
        json!({ "id": "e", "schemaVersion": 1, "taskId": "t", "agentId": "a", "timestamp": 1, "type": t, "summary": t, "redactedPayloadJson": p.to_string() })
    }

    #[test]
    fn keeps_the_conversation_and_drops_native_sessions() {
        let v = crate::agent::recorder::EVENT_SCHEMA_VERSION;
        let data = json!({ "schemaVersion": v, "task": { "id": "t1", "title": "fix cart" }, "artifacts": [], "events": [
            ev("task.created", json!({ "prompt": "fix cart" })),
            ev("user.message", json!({ "prompt": "fix cart" })),
            ev("provider.run", json!({ "kind": "claude-code", "status": "ok", "conversationId": "sess-1" })),
            ev("model.response", json!({ "text": "done" })),
            ev("task.status", json!({})),
        ] });
        let p = plan(&data).unwrap();
        assert_eq!(p.prompt.as_deref(), Some("fix cart"));
        assert_eq!(p.title, "fix cart (imported)");
        assert_eq!(p.events.iter().map(|e| e.0.as_str()).collect::<Vec<_>>(), ["user.message", "provider.run", "model.response"]);
        assert!(p.events[1].2.get("conversationId").is_none());
    }

    #[test]
    fn rejects_files_that_are_not_exports() {
        assert!(plan(&json!([])).is_err());
        assert!(plan(&json!({ "schemaVersion": 99, "task": { "id": "t" }, "events": [] })).is_err());
        let v = crate::agent::recorder::EVENT_SCHEMA_VERSION;
        assert!(plan(&json!({ "schemaVersion": v, "task": { "id": "t" }, "events": [ev("Bad Type!", json!({}))] })).is_err());
        assert!(plan(&json!({ "schemaVersion": v, "task": { "id": "t" }, "events": [{ "type": "x", "summary": "s", "redactedPayloadJson": "[1]" }] })).is_err());
    }
}
