//! Flight Recorder (agent/recorder.ts). Append-only, schema-versioned, redacted before persistence. Status changes and
//! their events are written in one transaction. `recover` turns interrupted work into a recorded failure; it never
//! resumes or re-applies a patch.
use crate::db::{sql_err, Db};
use crate::util::{new_id, now_ms, payload_of, squash_ws, take};
use once_cell::sync::Lazy;
use orbyte_core::redact::{REDACTED, REDACTOR};
use orbyte_core::{AppError, AppResult, ErrorCode};
use regex::Regex;
use rusqlite::{params, Connection, OptionalExtension, Row, TransactionBehavior};
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::sync::Arc;

pub const EVENT_SCHEMA_VERSION: i64 = 1;
pub const MAX_PAYLOAD_JSON: usize = 64 * 1024;
pub const MAX_SUMMARY: usize = 500;
static SECRET_KEY: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)token|secret|password|passwd|api[-_]?key|authorization|cookie|credential|private[-_]?key").unwrap());
const OPEN: [&str; 3] = ["queued", "running", "awaiting-approval"];
const NEED: &str = "The Flight Recorder is unavailable in safe mode, so agent tasks cannot run";

/// Every recorded event type (shared/schemas/agent.ts `EventType`).
pub const EVENT_TYPES: [&str; 34] = [
    "task.created", "user.message", "task.undone", "checkpoint.not-persisted", "task.status", "task.interrupted", "model.response", "patch.prepared",
    "patch.rejected-by-engine", "approval.requested", "approval.granted", "approval.rejected", "approval.partial", "patch.applied", "patch.failed",
    "patch.expired", "provider.run", "provider.switched", "route.decided", "route.fallback", "skills.used", "attachments.added", "agent.direct-edit",
    "context.supplied", "context.external-change", "context.open-file", "context.compacted", "context.compact-failed", "fork.created", "fork.resumed",
    "chat.side", "chat.imported", "patch.checked", "error",
];

/// Redacts known secret patterns and registered values in every string, and the whole value of secret-named keys.
pub fn redact_payload(v: &Value, depth: usize) -> Value {
    if depth > 20 {
        return json!("[TOO DEEP]");
    }
    match v {
        Value::String(s) => Value::String(REDACTOR.redact(s)),
        Value::Array(a) => Value::Array(a.iter().map(|x| redact_payload(x, depth + 1)).collect()),
        Value::Object(o) => Value::Object(o.iter().map(|(k, x)| (k.clone(), if SECRET_KEY.is_match(k) { json!(REDACTED) } else { redact_payload(x, depth + 1) })).collect()),
        other => other.clone(),
    }
}

fn serialize(payload: &Value) -> String {
    let json = redact_payload(payload, 0).to_string();
    if json.len() <= MAX_PAYLOAD_JSON {
        json
    } else {
        json!({ "truncated": true, "bytes": json.len(), "head": take(&json, 4096) }).to_string()
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TaskRun {
    pub id: String,
    pub workspace_id: String,
    pub mode: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentEvent {
    pub id: String,
    pub schema_version: i64,
    pub task_id: String,
    pub agent_id: String,
    pub timestamp: i64,
    #[serde(rename = "type")]
    pub kind: String,
    pub summary: String,
    pub redacted_payload_json: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub artifact_id: Option<String>,
}

impl AgentEvent {
    pub fn payload(&self) -> Map<String, Value> {
        payload_of(&self.redacted_payload_json)
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PatchArtifact {
    pub id: String,
    pub task_id: String,
    pub path: String,
    pub base_hash: Option<String>,
    pub new_hash: String,
    pub diff: String,
    pub state: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskExport {
    pub schema_version: i64,
    pub task: TaskRun,
    pub events: Vec<AgentEvent>,
    pub artifacts: Vec<PatchArtifact>,
}

/// What to append: an event type, a summary and an optional payload / artifact id.
#[derive(Debug, Clone, Default)]
pub struct Append {
    pub kind: String,
    pub summary: String,
    pub payload: Option<Value>,
    pub artifact_id: Option<String>,
}
impl Append {
    pub fn new(kind: &str, summary: impl Into<String>) -> Self {
        Self { kind: kind.into(), summary: summary.into(), payload: None, artifact_id: None }
    }
    pub fn payload(mut self, p: Value) -> Self {
        self.payload = Some(p);
        self
    }
    pub fn artifact(mut self, id: impl Into<String>) -> Self {
        self.artifact_id = Some(id.into());
        self
    }
}

/// One-line chat title from a prompt.
pub fn title_of(prompt: &str) -> String {
    let line = squash_ws(prompt.trim().split('\n').next().unwrap_or("").trim_end_matches('\r').trim());
    if line.chars().count() > 60 {
        format!("{}…", take(&line, 59))
    } else {
        line
    }
}

fn to_task(r: &Row) -> rusqlite::Result<TaskRun> {
    Ok(TaskRun {
        id: r.get("id")?,
        workspace_id: r.get("workspace_id")?,
        mode: r.get("mode")?,
        status: r.get("status")?,
        title: r.get::<_, Option<String>>("title")?.filter(|t| !t.is_empty()),
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
    })
}
fn to_event(r: &Row) -> rusqlite::Result<AgentEvent> {
    Ok(AgentEvent {
        id: r.get("id")?,
        schema_version: r.get("schema_version")?,
        task_id: r.get("task_id")?,
        agent_id: r.get("agent_id")?,
        timestamp: r.get("timestamp")?,
        kind: r.get("type")?,
        summary: r.get("summary")?,
        redacted_payload_json: r.get("payload_json")?,
        artifact_id: r.get("artifact_id")?,
    })
}
fn to_patch(r: &Row) -> rusqlite::Result<PatchArtifact> {
    Ok(PatchArtifact {
        id: r.get("id")?,
        task_id: r.get("task_id")?,
        path: r.get("path")?,
        base_hash: r.get("base_hash")?,
        new_hash: r.get("new_hash")?,
        diff: r.get("diff")?,
        state: r.get("state")?,
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
    })
}

#[derive(Clone)]
pub struct Recorder {
    pub db: Arc<Db>,
    pub agent_id: String,
}

fn tx<T>(c: &mut Connection, f: impl FnOnce(&Connection) -> AppResult<T>) -> AppResult<T> {
    let t = c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(sql_err)?;
    let out = f(&t)?;
    t.commit().map_err(sql_err)?;
    Ok(out)
}

fn insert_event(c: &Connection, agent_id: &str, task_id: &str, e: &Append) -> AppResult<AgentEvent> {
    let ev = AgentEvent {
        id: new_id(),
        schema_version: EVENT_SCHEMA_VERSION,
        task_id: task_id.into(),
        agent_id: agent_id.into(),
        timestamp: now_ms(),
        kind: e.kind.clone(),
        summary: take(&REDACTOR.redact(&e.summary), MAX_SUMMARY),
        redacted_payload_json: serialize(e.payload.as_ref().unwrap_or(&json!({}))),
        artifact_id: e.artifact_id.clone(),
    };
    c.execute(
        "INSERT INTO events (id, schema_version, task_id, agent_id, timestamp, type, summary, payload_json, artifact_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params![ev.id, ev.schema_version, ev.task_id, ev.agent_id, ev.timestamp, ev.kind, ev.summary, ev.redacted_payload_json, ev.artifact_id],
    )
    .map_err(sql_err)?;
    Ok(ev)
}

/// `setStatus` inside a transaction: `event` is merged over the default `task.status` event.
fn set_status_in(c: &Connection, agent_id: &str, task_id: &str, status: &str, e: Option<Append>) -> AppResult<()> {
    let n = c.execute("UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?", params![status, now_ms(), task_id]).map_err(sql_err)?;
    if n == 0 {
        return Err(AppError::not_found("Task not found"));
    }
    let e = e.unwrap_or_default();
    let mut payload = Map::new();
    payload.insert("status".into(), json!(status));
    if let Some(Value::Object(extra)) = &e.payload {
        for (k, v) in extra {
            payload.insert(k.clone(), v.clone());
        }
    }
    let ev = Append {
        kind: if e.kind.is_empty() { "task.status".into() } else { e.kind },
        summary: if e.summary.is_empty() { format!("Status: {status}") } else { e.summary },
        payload: Some(Value::Object(payload)),
        artifact_id: e.artifact_id,
    };
    insert_event(c, agent_id, task_id, &ev)?;
    Ok(())
}

fn get_task_in(c: &Connection, id: &str) -> AppResult<TaskRun> {
    c.query_row("SELECT * FROM tasks WHERE id = ?", [id], to_task).optional().map_err(sql_err)?.ok_or_else(|| AppError::not_found("Task not found"))
}
fn get_patch_in(c: &Connection, id: &str) -> AppResult<PatchArtifact> {
    c.query_row("SELECT * FROM patch_artifacts WHERE id = ?", [id], to_patch).optional().map_err(sql_err)?.ok_or_else(|| AppError::not_found("Patch not found"))
}

impl Recorder {
    pub fn new(db: Arc<Db>) -> Self {
        Self { db, agent_id: "agent-1".into() }
    }

    /// `prompt` is kept in the task.created event so the Assistant can show what was asked.
    pub fn create_task(&self, workspace_id: &str, mode: Option<&str>, prompt: Option<&str>) -> AppResult<TaskRun> {
        let id = new_id();
        let t = now_ms();
        let mode = mode.unwrap_or("approval-first");
        let title = prompt.map(|p| REDACTOR.redact(&title_of(p))).filter(|s| !s.is_empty());
        let agent = self.agent_id.clone();
        self.db.with(NEED, |c| {
            tx(c, |c| {
                c.execute("INSERT INTO tasks (id, workspace_id, mode, status, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)", params![id, workspace_id, mode, "queued", title, t, t]).map_err(sql_err)?;
                let payload = match prompt {
                    None => json!({ "mode": mode }),
                    Some(p) => json!({ "mode": mode, "prompt": p }),
                };
                insert_event(c, &agent, &id, &Append::new("task.created", "Task created").payload(payload))?;
                Ok(())
            })
        })?;
        self.get_task(&id)
    }

    pub fn get_task(&self, id: &str) -> AppResult<TaskRun> {
        self.db.with(NEED, |c| get_task_in(c, id))
    }

    pub fn list_tasks(&self, limit: usize) -> AppResult<Vec<TaskRun>> {
        self.db.with(NEED, |c| {
            let mut st = c.prepare("SELECT * FROM tasks ORDER BY created_at DESC, id LIMIT ?").map_err(sql_err)?;
            let rows: Vec<TaskRun> = st.query_map([limit as i64], to_task).map_err(sql_err)?.collect::<Result<_, _>>().map_err(sql_err)?;
            Ok(rows
                .into_iter()
                .map(|mut row| {
                    if row.title.is_none() {
                        // Tasks made before titles existed: derive one from the recorded first message.
                        let ev: Option<String> = c.query_row("SELECT payload_json FROM events WHERE task_id = ? AND type = 'task.created' ORDER BY seq LIMIT 1", [&row.id], |r| r.get(0)).optional().ok().flatten();
                        if let Some(p) = ev.map(|j| payload_of(&j)) {
                            if let Some(pr) = p.get("prompt").and_then(Value::as_str).filter(|s| !s.trim().is_empty()) {
                                row.title = Some(title_of(pr));
                            }
                        }
                    }
                    row
                })
                .collect())
        })
    }

    /// Renames a chat. Display only: events stay append-only.
    pub fn rename_task(&self, task_id: &str, title: &str) -> AppResult<TaskRun> {
        let t = take(&squash_ws(title.trim()), 120);
        if t.is_empty() {
            return Err(AppError::validation("A chat title cannot be empty"));
        }
        let n = self.db.with(NEED, |c| c.execute("UPDATE tasks SET title = ? WHERE id = ?", params![REDACTOR.redact(&t), task_id]).map_err(sql_err))?;
        if n == 0 {
            return Err(AppError::not_found("Task not found"));
        }
        self.get_task(task_id)
    }

    pub fn set_status(&self, task_id: &str, status: &str, e: Option<Append>) -> AppResult<TaskRun> {
        let agent = self.agent_id.clone();
        self.db.with(NEED, |c| tx(c, |c| set_status_in(c, &agent, task_id, status, e)))?;
        self.get_task(task_id)
    }

    pub fn append(&self, task_id: &str, e: Append) -> AppResult<AgentEvent> {
        let agent = self.agent_id.clone();
        self.db.with(NEED, |c| {
            tx(c, |c| {
                let exists: Option<i64> = c.query_row("SELECT 1 FROM tasks WHERE id = ?", [task_id], |r| r.get(0)).optional().map_err(sql_err)?;
                if exists.is_none() {
                    return Err(AppError::not_found("Task not found"));
                }
                insert_event(c, &agent, task_id, &e)
            })
        })
    }

    /// Every agent run recorded since `since` (ms): (workspace id, time, provider.run payload). For the usage view.
    pub fn run_rows(&self, since: i64) -> AppResult<Vec<(String, i64, Value)>> {
        self.db.with(NEED, |c| {
            let mut st = c
                .prepare("SELECT t.workspace_id, e.timestamp, e.payload_json FROM events e JOIN tasks t ON t.id = e.task_id WHERE e.type = 'provider.run' AND e.timestamp >= ? ORDER BY e.seq")
                .map_err(sql_err)?;
            let v = st
                .query_map([since], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, String>(2)?)))
                .map_err(sql_err)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(sql_err)?;
            Ok(v.into_iter().map(|(w, t, p)| (w, t, Value::Object(payload_of(&p)))).collect())
        })
    }

    pub fn events(&self, task_id: &str) -> AppResult<Vec<AgentEvent>> {
        self.db.with(NEED, |c| {
            let mut st = c.prepare("SELECT * FROM events WHERE task_id = ? ORDER BY seq").map_err(sql_err)?;
            let v = st.query_map([task_id], to_event).map_err(sql_err)?.collect::<Result<Vec<_>, _>>().map_err(sql_err)?;
            Ok(v)
        })
    }

    pub fn save_patch(&self, task_id: &str, id: &str, path: &str, base_hash: Option<&str>, new_hash: &str, diff: &str) -> AppResult<PatchArtifact> {
        let t = now_ms();
        self.db.with(NEED, |c| {
            tx(c, |c| {
                c.execute(
                    "INSERT INTO patch_artifacts (id, task_id, path, base_hash, new_hash, diff, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    params![id, task_id, path, base_hash, new_hash, REDACTOR.redact(diff), "pending", t, t],
                )
                .map_err(sql_err)?;
                get_patch_in(c, id)
            })
        })
    }

    pub fn set_patch_state(&self, patch_id: &str, state: &str) -> AppResult<PatchArtifact> {
        self.db.with(NEED, |c| {
            tx(c, |c| {
                c.execute("UPDATE patch_artifacts SET state = ?, updated_at = ? WHERE id = ?", params![state, now_ms(), patch_id]).map_err(sql_err)?;
                get_patch_in(c, patch_id)
            })
        })
    }

    pub fn patches(&self, task_id: &str) -> AppResult<Vec<PatchArtifact>> {
        self.db.with(NEED, |c| {
            let mut st = c.prepare("SELECT * FROM patch_artifacts WHERE task_id = ? ORDER BY created_at, id").map_err(sql_err)?;
            let v = st.query_map([task_id], to_patch).map_err(sql_err)?.collect::<Result<Vec<_>, _>>().map_err(sql_err)?;
            Ok(v)
        })
    }

    /// Startup: open tasks become failed with a task.interrupted event; pending/approved patches expire.
    pub fn recover(&self) -> AppResult<(usize, usize)> {
        if !self.db.available() {
            return Ok((0, 0));
        }
        let agent = self.agent_id.clone();
        self.db.with(NEED, |c| {
            tx(c, |c| {
                let open: Vec<(String, String)> = {
                    let mut st = c.prepare("SELECT id, status FROM tasks WHERE status IN (?, ?, ?)").map_err(sql_err)?;
                    let v = st.query_map(params![OPEN[0], OPEN[1], OPEN[2]], |r| Ok((r.get(0)?, r.get(1)?))).map_err(sql_err)?.collect::<Result<Vec<_>, _>>().map_err(sql_err)?;
                    v
                };
                let stale: Vec<(String, String)> = {
                    let mut st = c.prepare("SELECT id, task_id FROM patch_artifacts WHERE state IN ('pending', 'approved')").map_err(sql_err)?;
                    let v = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).map_err(sql_err)?.collect::<Result<Vec<_>, _>>().map_err(sql_err)?;
                    v
                };
                for (pid, tid) in &stale {
                    c.execute("UPDATE patch_artifacts SET state = 'expired', updated_at = ? WHERE id = ?", params![now_ms(), pid]).map_err(sql_err)?;
                    insert_event(c, &agent, tid, &Append::new("patch.expired", "Patch expired: the app stopped before it was applied").artifact(pid.clone()))?;
                }
                for (tid, status) in &open {
                    set_status_in(c, &agent, tid, "failed", Some(Append::new("task.interrupted", format!("Interrupted while {status}; nothing was resumed")).payload(json!({ "previous": status }))))?;
                }
                Ok((open.len(), stale.len()))
            })
        })
    }

    /// Deletes a finished task with its events and patches. Open tasks cannot be deleted.
    pub fn delete_task(&self, task_id: &str) -> AppResult<bool> {
        self.db.with(NEED, |c| {
            tx(c, |c| {
                let status: Option<String> = c.query_row("SELECT status FROM tasks WHERE id = ?", [task_id], |r| r.get(0)).optional().map_err(sql_err)?;
                let Some(status) = status else { return Ok(false) };
                if OPEN.contains(&status.as_str()) {
                    return Err(AppError::new(ErrorCode::Conflict, "Cancel the task before deleting it"));
                }
                c.execute("INSERT INTO purge_gate (task_id) VALUES (?)", [task_id]).map_err(sql_err)?;
                c.execute("DELETE FROM events WHERE task_id = ?", [task_id]).map_err(sql_err)?;
                c.execute("DELETE FROM patch_artifacts WHERE task_id = ?", [task_id]).map_err(sql_err)?;
                c.execute("DELETE FROM tasks WHERE id = ?", [task_id]).map_err(sql_err)?;
                c.execute("DELETE FROM purge_gate WHERE task_id = ?", [task_id]).map_err(sql_err)?;
                Ok(true)
            })
        })
    }

    pub fn export(&self, task_id: &str) -> AppResult<TaskExport> {
        let task = self.get_task(task_id)?;
        Ok(TaskExport { schema_version: EVENT_SCHEMA_VERSION, task, events: self.events(task_id)?, artifacts: self.patches(task_id)? })
    }
}

#[cfg(test)]
pub(crate) fn test_recorder() -> (tempfile::TempDir, Recorder) {
    let d = tempfile::tempdir().unwrap();
    crate::db::create_test_db(d.path());
    let db = Arc::new(Db::new(d.path().join(crate::db::DB_FILE), false));
    (d, Recorder::new(db))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lifecycle_redaction_and_append_only() {
        let (_d, r) = test_recorder();
        let t = r.create_task("ws1", None, Some("fix the bug\nsecond line")).unwrap();
        assert_eq!(t.status, "queued");
        assert_eq!(t.title.as_deref(), Some("fix the bug"));
        r.set_status(&t.id, "running", None).unwrap();
        let e = r.append(&t.id, Append::new("model.response", "token ghp_abcdefghijklmnopqrstuvwxyz0123456789").payload(json!({ "apiKey": "x", "nested": { "text": "sk-ant-abcdefghijklmnopqrstuvwxyz" } }))).unwrap();
        assert!(!e.summary.contains("ghp_"));
        let p = e.payload();
        assert_eq!(p["apiKey"], REDACTED);
        assert!(!p["nested"]["text"].as_str().unwrap().contains("sk-ant-a"));
        let evs = r.events(&t.id).unwrap();
        assert_eq!(evs.iter().map(|e| e.kind.as_str()).collect::<Vec<_>>(), vec!["task.created", "task.status", "model.response"]);
        assert_eq!(evs[1].payload()["status"], "running");
        // Events are append-only at the database level.
        let blocked = r.db.with("x", |c| c.execute("DELETE FROM events WHERE task_id = ?", [&t.id]).map_err(sql_err));
        assert!(blocked.is_err());
        assert_eq!(r.append("nope", Append::new("error", "x")).unwrap_err().code, ErrorCode::NotFound);
        let big = "y".repeat(MAX_PAYLOAD_JSON + 10);
        let e = r.append(&t.id, Append::new("error", "big").payload(json!({ "b": big }))).unwrap();
        assert_eq!(e.payload()["truncated"], true);
    }

    #[test]
    fn patches_recover_delete_export_rename() {
        let (_d, r) = test_recorder();
        let t = r.create_task("ws1", Some("autonomous"), None).unwrap();
        assert!(t.title.is_none());
        r.set_status(&t.id, "awaiting-approval", None).unwrap();
        r.save_patch(&t.id, "p1", "a.txt", None, "h", "diff").unwrap();
        assert_eq!(r.delete_task(&t.id).unwrap_err().code, ErrorCode::Conflict);
        assert_eq!(r.recover().unwrap(), (1, 1));
        assert_eq!(r.get_task(&t.id).unwrap().status, "failed");
        assert_eq!(r.patches(&t.id).unwrap()[0].state, "expired");
        assert!(r.events(&t.id).unwrap().iter().any(|e| e.kind == "task.interrupted"));
        assert_eq!(r.recover().unwrap(), (0, 0));
        assert_eq!(r.rename_task(&t.id, "  New   name ").unwrap().title.as_deref(), Some("New name"));
        assert_eq!(r.rename_task(&t.id, "   ").unwrap_err().code, ErrorCode::Validation);
        let x = r.export(&t.id).unwrap();
        assert_eq!(x.schema_version, 1);
        assert_eq!(x.artifacts.len(), 1);
        let v = serde_json::to_value(&x).unwrap();
        assert!(v["events"][0]["redactedPayloadJson"].is_string());
        assert!(r.delete_task(&t.id).unwrap());
        assert!(!r.delete_task(&t.id).unwrap());
        assert!(r.list_tasks(100).unwrap().is_empty());
    }
}
