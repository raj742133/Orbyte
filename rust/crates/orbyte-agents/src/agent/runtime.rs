//! Single-agent, approval-first runtime (agent/runtime.ts). The model is untrusted: every turn is validated as a
//! `ModelTurn` before anything acts on it. A patch reaches disk only through `PatchEngine::apply` after a decision
//! arrives through the `ApprovalBroker`. Every step is written to the Flight Recorder.
use super::recorder::{Append, Recorder};
use crate::patch::engine::{make_diff, PatchEngine, PatchOp};
use crate::util::{now_ms, take};
use orbyte_core::{AppError, AppResult, CancellationToken, ErrorCode};
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use tokio::sync::oneshot;

/// Approve, reject, or approve only some change blocks of the patch.
#[derive(Debug, Clone, PartialEq)]
pub enum Decision {
    Approve,
    Reject,
    Keep(Vec<i64>),
}

/// Bounded autonomy budgets (present only when the renderer opted the run in).
#[derive(Debug, Clone, Copy)]
pub struct Autonomy {
    pub max_steps: usize,
    pub max_patches: usize,
    pub max_files: usize,
    pub max_ms: i64,
}
pub const DEFAULT_AUTONOMY: Autonomy = Autonomy { max_steps: 20, max_patches: 10, max_files: 10, max_ms: 10 * 60_000 };

/// Files that can run code or change trust when written. These always need a click, even in autonomous mode.
pub fn is_sensitive_path(p: &str) -> bool {
    const FILES: [&str; 9] = ["package.json", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lockb", ".npmrc", ".yarnrc", ".yarnrc.yml"];
    const DIRS: [&str; 4] = [".github", ".vscode", ".husky", ".idea"];
    let segs: Vec<String> = p
        .replace('\\', "/")
        .split('/')
        .map(|s| s.split(':').next().unwrap_or("").trim_end_matches(['.', ' ']).to_lowercase())
        .filter(|s| !s.is_empty() && s != ".")
        .collect();
    let Some(base) = segs.last() else { return true };
    if segs.iter().any(|s| s.starts_with(".git") || s.starts_with(".orbyte") || DIRS.contains(&s.as_str())) {
        return true;
    }
    let tilde = base.as_bytes().windows(2).any(|w| w[0] == b'~' && w[1].is_ascii_digit());
    base.starts_with(".env") || FILES.contains(&base.as_str()) || tilde
}

/// Full text of a waiting patch for the in-editor review (engine output, never the model's).
#[derive(Debug, Clone, Serialize)]
pub struct PatchPreview {
    pub path: String,
    pub base: Option<String>,
    pub proposed: String,
    pub diff: String,
}

type PreviewFn = Arc<dyn Fn() -> AppResult<PatchPreview> + Send + Sync>;
struct Waiting {
    task_id: String,
    tx: oneshot::Sender<Decision>,
    preview: Option<PreviewFn>,
}

/// Holds one pending decision per patch. Only `decide` (approvals:decide) can resolve it.
#[derive(Default)]
pub struct ApprovalBroker {
    waiting: Mutex<Vec<(String, Waiting)>>,
}

pub struct Cancelled;

impl ApprovalBroker {
    pub fn preview(&self, task_id: &str, patch_id: &str) -> AppResult<PatchPreview> {
        let f = {
            let g = self.waiting.lock();
            let w = g.iter().find(|(id, w)| id == patch_id && w.task_id == task_id).map(|(_, w)| w).ok_or_else(|| AppError::not_found("No patch is waiting for that decision"))?;
            w.preview.clone().ok_or_else(|| AppError::not_found("This change has no preview"))?
        };
        f()
    }

    pub async fn wait(&self, task_id: &str, patch_id: &str, cancel: &CancellationToken, preview: Option<PreviewFn>) -> Result<Decision, Cancelled> {
        if cancel.is_cancelled() {
            return Err(Cancelled);
        }
        let (tx, rx) = oneshot::channel();
        self.waiting.lock().push((patch_id.to_string(), Waiting { task_id: task_id.into(), tx, preview }));
        tokio::select! {
            d = rx => d.map_err(|_| Cancelled),
            _ = cancel.cancelled() => {
                self.waiting.lock().retain(|(id, _)| id != patch_id);
                Err(Cancelled)
            }
        }
    }

    pub fn decide(&self, task_id: &str, patch_id: &str, decision: Decision) -> AppResult<()> {
        let mut g = self.waiting.lock();
        // The task id must match too, so a decision cannot be routed to another task's patch.
        let i = g.iter().position(|(id, w)| id == patch_id && w.task_id == task_id).ok_or_else(|| AppError::not_found("No patch is waiting for that decision"))?;
        let (_, w) = g.remove(i);
        let _ = w.tx.send(decision);
        Ok(())
    }

    pub fn pending(&self) -> Vec<(String, String)> {
        self.waiting.lock().iter().map(|(p, w)| (w.task_id.clone(), p.clone())).collect()
    }
}

/// One model call: raw, untrusted output, validated by the runtime.
#[derive(Debug, Clone, Default)]
pub struct NextInput {
    pub task_id: Option<String>,
    pub prompt: String,
    pub history: Vec<String>,
}

#[async_trait::async_trait]
pub trait ModelClient: Send + Sync {
    async fn next(&self, input: NextInput, cancel: &CancellationToken) -> AppResult<Value>;
}

/// A validated `ModelTurn`.
#[derive(Debug, Clone, PartialEq)]
pub enum ModelTurn {
    Final { message: String },
    Patch { message: String, ops: Vec<PatchOp> },
}
impl ModelTurn {
    pub fn message(&self) -> &str {
        match self {
            Self::Final { message } | Self::Patch { message, .. } => message,
        }
    }
}

const MAX_TEXT: usize = 1024 * 1024;

/// `ModelTurn.safeParse`: a strict discriminated union. Errors list up to three issues as "path message".
pub fn parse_model_turn(v: &Value) -> Result<ModelTurn, String> {
    let Some(o) = v.as_object() else { return Err("(root) Invalid input: expected object".into()) };
    let t = o.get("type").and_then(Value::as_str);
    let mut issues: Vec<String> = vec![];
    let msg = match o.get("message") {
        Some(Value::String(s)) if s.chars().count() <= 10_000 => s.clone(),
        Some(Value::String(_)) => {
            issues.push("message Too big: expected string to have <=10000 characters".into());
            String::new()
        }
        _ => {
            issues.push("message Invalid input: expected string".into());
            String::new()
        }
    };
    match t {
        Some("final") => {
            for k in o.keys().filter(|k| *k != "type" && *k != "message") {
                issues.push(format!("(root) Unrecognized key: \"{k}\""));
            }
            if issues.is_empty() {
                return Ok(ModelTurn::Final { message: msg });
            }
        }
        Some("patch") => {
            for k in o.keys().filter(|k| !["type", "message", "ops"].contains(&k.as_str())) {
                issues.push(format!("(root) Unrecognized key: \"{k}\""));
            }
            let mut ops = vec![];
            match o.get("ops").and_then(Value::as_array) {
                None => issues.push("ops Invalid input: expected array".into()),
                Some(a) if a.is_empty() => issues.push("ops Too small: expected array to have >=1 items".into()),
                Some(a) if a.len() > 20 => issues.push("ops Too big: expected array to have <=20 items".into()),
                Some(a) => {
                    for (i, op) in a.iter().enumerate() {
                        let Some(m) = op.as_object() else {
                            issues.push(format!("ops.{i} Invalid input: expected object"));
                            continue;
                        };
                        if let Some(k) = m.keys().find(|k| !["path", "search", "replace"].contains(&k.as_str())) {
                            issues.push(format!("ops.{i} Unrecognized key: \"{k}\""));
                        }
                        let s = |k: &str, min: usize, max: usize| match m.get(k) {
                            Some(Value::String(x)) if x.chars().count() >= min && x.chars().count() <= max => Ok(x.clone()),
                            _ => Err(format!("ops.{i}.{k} Invalid input")),
                        };
                        match (s("path", 1, 1024), s("search", 0, MAX_TEXT), s("replace", 0, MAX_TEXT)) {
                            (Ok(path), Ok(search), Ok(replace)) => ops.push(PatchOp { path, search, replace }),
                            (a, b, c) => issues.extend([a.err(), b.err(), c.err()].into_iter().flatten()),
                        }
                    }
                }
            }
            if issues.is_empty() {
                return Ok(ModelTurn::Patch { message: msg, ops });
            }
        }
        _ => return Err("type Invalid input".into()),
    }
    Err(issues.into_iter().take(3).collect::<Vec<_>>().join("; "))
}

fn code_str(e: &AppError) -> Value {
    serde_json::to_value(e.code).unwrap_or(json!("INTERNAL"))
}

pub struct AgentRuntime<'a> {
    pub engine: &'a PatchEngine,
    pub recorder: &'a Recorder,
    pub model: &'a dyn ModelClient,
    pub broker: &'a ApprovalBroker,
    pub max_steps: Option<usize>,
    pub autonomy: Option<Autonomy>,
    /// Called after a patch was written to disk (checkpoint bookkeeping).
    pub on_applied: Option<&'a (dyn Fn(&str) + Send + Sync)>,
}

enum Step {
    Final,
    Continue,
}
enum Stop {
    Cancelled,
    Failed(AppError),
}
impl From<AppError> for Stop {
    fn from(e: AppError) -> Self {
        Stop::Failed(e)
    }
}

struct AutoState {
    patches: usize,
    files: HashSet<String>,
    started: i64,
}

impl AgentRuntime<'_> {
    fn manual_reason(&self, path: &str, st: &AutoState) -> Option<&'static str> {
        let Some(a) = self.autonomy else { return Some("approval-first mode") };
        if is_sensitive_path(path) {
            return Some("sensitive path");
        }
        if st.patches >= a.max_patches {
            return Some("patch budget reached");
        }
        if !st.files.contains(path) && st.files.len() >= a.max_files {
            return Some("file budget reached");
        }
        if now_ms() - st.started >= a.max_ms {
            return Some("time budget reached");
        }
        None
    }

    async fn step(&self, task_id: &str, prompt: &str, history: &mut Vec<String>, cancel: &CancellationToken, st: &mut AutoState) -> Result<Step, Stop> {
        let raw = self.model.next(NextInput { task_id: Some(task_id.into()), prompt: prompt.into(), history: history.clone() }, cancel).await?;
        if cancel.is_cancelled() {
            return Err(Stop::Cancelled);
        }
        let turn = parse_model_turn(&raw).map_err(|i| AppError::validation(format!("Model output was rejected: {i}")))?;
        let (ty, ops) = match &turn {
            ModelTurn::Final { .. } => ("final", vec![]),
            ModelTurn::Patch { ops, .. } => ("patch", ops.clone()),
        };
        let summary = take(turn.message(), 200);
        self.recorder.append(
            task_id,
            Append::new("model.response", if summary.is_empty() { ty.to_string() } else { summary }).payload(json!({ "type": ty, "message": turn.message(), "ops": ops.iter().map(|o| o.path.clone()).collect::<Vec<_>>() })),
        )?;
        if ty == "final" {
            return Ok(Step::Final);
        }
        for op in ops {
            if cancel.is_cancelled() {
                return Err(Stop::Cancelled);
            }
            let patch = match self.engine.prepare(&op) {
                Ok(p) => p,
                Err(e) => {
                    self.recorder.append(task_id, Append::new("patch.rejected-by-engine", format!("{}: {}", op.path, e.message)).payload(json!({ "path": op.path, "code": code_str(&e) })))?;
                    history.push(format!("Patch to {} was not prepared: {}", op.path, e.message));
                    continue;
                }
            };
            self.recorder.save_patch(task_id, &patch.id, &patch.path, patch.base_hash.as_deref(), &patch.new_hash, &patch.diff)?;
            self.recorder.append(task_id, Append::new("patch.prepared", format!("Prepared {}", patch.path)).artifact(patch.id.clone()).payload(json!({ "path": patch.path })))?;
            let reason = self.manual_reason(&patch.path, st);
            let is_auto = reason.is_none();
            let decision = if is_auto {
                Decision::Approve
            } else {
                let why = if self.autonomy.is_some() { format!(" (needs approval: {})", reason.unwrap()) } else { String::new() };
                self.recorder.set_status(task_id, "awaiting-approval", Some(Append::new("approval.requested", format!("Approve change to {}?{why}", patch.path)).artifact(patch.id.clone())))?;
                let engine_patch = self.engine.get(&patch.id)?;
                let preview: PreviewFn = Arc::new(move || {
                    let p = &engine_patch;
                    Ok(PatchPreview { path: p.path.clone(), base: p.before.clone(), proposed: p.new_content.clone(), diff: make_diff(&p.path, p.before.as_deref().unwrap_or(""), &p.new_content)? })
                });
                match self.broker.wait(task_id, &patch.id, cancel, Some(preview)).await {
                    Ok(d) => d,
                    Err(Cancelled) => {
                        let _ = self.engine.reject(&patch.id);
                        let _ = self.recorder.set_patch_state(&patch.id, "expired");
                        return Err(Stop::Cancelled);
                    }
                }
            };
            if decision == Decision::Reject {
                self.engine.reject(&patch.id)?;
                self.recorder.set_patch_state(&patch.id, "rejected")?;
                self.recorder.set_status(task_id, "running", Some(Append::new("approval.rejected", format!("Rejected {}", patch.path)).artifact(patch.id.clone())))?;
                history.push(format!("The user rejected the change to {}.", patch.path));
                continue;
            }
            if let Decision::Keep(keep) = &decision {
                let narrowed = self.engine.narrow(&patch.id, keep)?;
                self.recorder.append(task_id, Append::new("approval.partial", format!("Kept {} of the proposed changes to {}", keep.len(), patch.path)).artifact(patch.id.clone()).payload(json!({ "kept": keep, "newHash": narrowed.new_hash })))?;
                history.push(format!("The user accepted only some of the changes to {}; the others were skipped.", patch.path));
            }
            self.engine.approve(&patch.id)?;
            self.recorder.set_patch_state(&patch.id, "approved")?;
            let granted = if is_auto {
                Append::new("approval.granted", format!("Auto-approved {} (autonomous mode)", patch.path)).artifact(patch.id.clone()).payload(json!({ "auto": true }))
            } else {
                Append::new("approval.granted", format!("Approved {}", patch.path)).artifact(patch.id.clone())
            };
            self.recorder.set_status(task_id, "running", Some(granted))?;
            match self.engine.apply(&patch.id) {
                Ok(_) => {
                    self.recorder.set_patch_state(&patch.id, "applied")?;
                    self.recorder.append(task_id, Append::new("patch.applied", format!("Applied {}", patch.path)).artifact(patch.id.clone()))?;
                    if is_auto {
                        st.patches += 1;
                        st.files.insert(patch.path.clone());
                    }
                    if let Some(f) = self.on_applied {
                        f(&patch.id);
                    }
                    history.push(format!("Applied the change to {}.", patch.path));
                }
                Err(e) => {
                    self.recorder.set_patch_state(&patch.id, "failed")?;
                    self.recorder.append(task_id, Append::new("patch.failed", format!("{}: {}", patch.path, e.message)).artifact(patch.id.clone()).payload(json!({ "code": code_str(&e) })))?;
                    history.push(format!("The change to {} could not be applied: {}", patch.path, e.message));
                }
            }
        }
        Ok(Step::Continue)
    }

    /// `seed` is the earlier conversation of a continued chat, given to the model as context.
    pub async fn run(&self, task_id: &str, prompt: &str, cancel: &CancellationToken, seed: Vec<String>) -> &'static str {
        let mut history = seed;
        let max_steps = self.max_steps.or(self.autonomy.map(|a| a.max_steps)).unwrap_or(8);
        let mut st = AutoState { patches: 0, files: HashSet::new(), started: now_ms() };
        let _ = self.recorder.set_status(task_id, "running", None);
        let mut result: Result<bool, Stop> = Ok(false);
        for _ in 0..max_steps {
            if cancel.is_cancelled() {
                result = Err(Stop::Cancelled);
                break;
            }
            match self.step(task_id, prompt, &mut history, cancel, &mut st).await {
                Ok(Step::Final) => {
                    result = Ok(true);
                    break;
                }
                Ok(Step::Continue) => {}
                Err(e) => {
                    result = Err(e);
                    break;
                }
            }
        }
        match result {
            Ok(true) => {
                let _ = self.recorder.set_status(task_id, "completed", None);
                "completed"
            }
            Ok(false) => {
                let _ = self.recorder.set_status(task_id, "failed", Some(Append::new("error", format!("Stopped after {max_steps} steps without a final answer")).payload(json!({ "code": "MAX_STEPS" }))));
                "failed"
            }
            Err(Stop::Cancelled) => {
                let _ = self.recorder.set_status(task_id, "cancelled", Some(Append::new("", "Cancelled by the user")));
                "cancelled"
            }
            Err(Stop::Failed(_)) if cancel.is_cancelled() => {
                let _ = self.recorder.set_status(task_id, "cancelled", Some(Append::new("", "Cancelled by the user")));
                "cancelled"
            }
            Err(Stop::Failed(e)) => {
                let _ = self.recorder.set_status(task_id, "failed", Some(Append::new("error", e.message.clone()).payload(json!({ "code": code_str(&e) }))));
                "failed"
            }
        }
    }
}

/// Test double: replies from a script of turns, one per call.
#[cfg(test)]
pub(crate) struct ScriptedModel {
    pub turns: Mutex<std::collections::VecDeque<AppResult<Value>>>,
    pub seen: Mutex<Vec<NextInput>>,
}
#[cfg(test)]
impl ScriptedModel {
    pub fn new(turns: Vec<AppResult<Value>>) -> Self {
        Self { turns: Mutex::new(turns.into()), seen: Mutex::new(vec![]) }
    }
}
#[cfg(test)]
#[async_trait::async_trait]
impl ModelClient for ScriptedModel {
    async fn next(&self, input: NextInput, _cancel: &CancellationToken) -> AppResult<Value> {
        self.seen.lock().push(input);
        self.turns.lock().pop_front().unwrap_or_else(|| Ok(json!({ "type": "final", "message": "done" })))
    }
}

#[allow(dead_code)]
fn _unused(_: HashMap<(), ()>, _: ErrorCode) {}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::recorder::test_recorder;
    use crate::ws::Workspace;

    #[test]
    fn sensitive_paths() {
        for p in ["package.json", "sub/.env.local", ".github/workflows/x.yml", ".git/config", "PACKAG~1.JSO", "a/.vscode/settings.json", "package.json:stream", "Package.JSON. ", ".orbyte/x", ""] {
            assert!(is_sensitive_path(p), "{p}");
        }
        for p in ["src/a.ts", "README.md", "docs/env.md"] {
            assert!(!is_sensitive_path(p), "{p}");
        }
    }

    #[test]
    fn model_turn_validation() {
        assert!(matches!(parse_model_turn(&json!({ "type": "final", "message": "hi" })), Ok(ModelTurn::Final { .. })));
        assert!(parse_model_turn(&json!({ "type": "final", "message": "hi", "x": 1 })).is_err());
        assert!(parse_model_turn(&json!({ "type": "patch", "message": "m", "ops": [] })).is_err());
        assert!(parse_model_turn(&json!({ "type": "patch", "message": "m", "ops": [{ "path": "a", "search": "", "replace": "x", "extra": 1 }] })).is_err());
        assert!(parse_model_turn(&json!({ "type": "other" })).is_err());
        assert!(parse_model_turn(&json!("text")).is_err());
    }

    struct Fx {
        _d: tempfile::TempDir,
        w: tempfile::TempDir,
        rec: Recorder,
        engine: PatchEngine,
        broker: Arc<ApprovalBroker>,
    }
    fn fx() -> Fx {
        let (d, rec) = test_recorder();
        let w = tempfile::tempdir().unwrap();
        std::fs::write(w.path().join("a.txt"), "hello\n").unwrap();
        let engine = PatchEngine::new(Workspace::open(w.path()).unwrap());
        Fx { _d: d, w, rec, engine, broker: Arc::new(ApprovalBroker::default()) }
    }
    fn patch_turn(path: &str, search: &str, replace: &str) -> AppResult<Value> {
        Ok(json!({ "type": "patch", "message": "change", "ops": [{ "path": path, "search": search, "replace": replace }] }))
    }

    #[tokio::test]
    async fn approval_first_applies_only_after_approve() {
        let f = fx();
        let task = f.rec.create_task("ws", None, Some("p")).unwrap();
        let model = ScriptedModel::new(vec![patch_turn("a.txt", "hello", "bye"), Ok(json!({ "type": "final", "message": "ok" }))]);
        let cancel = CancellationToken::new();
        let broker = f.broker.clone();
        let tid = task.id.clone();
        let w = f.w.path().to_path_buf();
        let approver = tokio::spawn(async move {
            loop {
                if let Some((t, p)) = broker.pending().first().cloned() {
                    assert_eq!(std::fs::read_to_string(w.join("a.txt")).unwrap(), "hello\n");
                    let pv = broker.preview(&t, &p).unwrap();
                    assert_eq!(pv.proposed, "bye\n");
                    assert!(broker.decide("other-task", &p, Decision::Approve).is_err());
                    broker.decide(&tid, &p, Decision::Approve).unwrap();
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        });
        let rt = AgentRuntime { engine: &f.engine, recorder: &f.rec, model: &model, broker: &f.broker, max_steps: None, autonomy: None, on_applied: None };
        assert_eq!(rt.run(&task.id, "p", &cancel, vec![]).await, "completed");
        approver.await.unwrap();
        assert_eq!(std::fs::read_to_string(f.w.path().join("a.txt")).unwrap(), "bye\n");
        let kinds: Vec<String> = f.rec.events(&task.id).unwrap().into_iter().map(|e| e.kind).collect();
        for k in ["model.response", "patch.prepared", "approval.requested", "approval.granted", "patch.applied"] {
            assert!(kinds.contains(&k.to_string()), "{k}");
        }
        assert_eq!(f.rec.patches(&task.id).unwrap()[0].state, "applied");
        assert!(model.seen.lock()[1].history.contains(&"Applied the change to a.txt.".to_string()));
    }

    #[tokio::test]
    async fn rejects_invalid_output_and_cancels_while_waiting() {
        let f = fx();
        let task = f.rec.create_task("ws", None, None).unwrap();
        let model = ScriptedModel::new(vec![Ok(json!({ "type": "nope" }))]);
        let rt = AgentRuntime { engine: &f.engine, recorder: &f.rec, model: &model, broker: &f.broker, max_steps: None, autonomy: None, on_applied: None };
        assert_eq!(rt.run(&task.id, "p", &CancellationToken::new(), vec![]).await, "failed");
        assert!(f.rec.events(&task.id).unwrap().iter().any(|e| e.kind == "error" && e.summary.starts_with("Model output was rejected")));

        let t2 = f.rec.create_task("ws", None, None).unwrap();
        let model = ScriptedModel::new(vec![patch_turn("a.txt", "hello", "bye")]);
        let rt = AgentRuntime { engine: &f.engine, recorder: &f.rec, model: &model, broker: &f.broker, max_steps: None, autonomy: None, on_applied: None };
        let cancel = CancellationToken::new();
        let c2 = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            c2.cancel();
        });
        assert_eq!(rt.run(&t2.id, "p", &cancel, vec![]).await, "cancelled");
        assert_eq!(f.rec.patches(&t2.id).unwrap()[0].state, "expired");
        assert!(f.broker.pending().is_empty());
        assert_eq!(std::fs::read_to_string(f.w.path().join("a.txt")).unwrap(), "hello\n");
    }

    #[tokio::test]
    async fn autonomy_auto_applies_but_not_sensitive_paths_and_budgets_hold() {
        let f = fx();
        let task = f.rec.create_task("ws", Some("autonomous"), None).unwrap();
        let model = ScriptedModel::new(vec![patch_turn("b.txt", "", "new\n"), patch_turn("c.txt", "", "c\n"), Ok(json!({ "type": "final", "message": "ok" }))]);
        let auto = Autonomy { max_patches: 1, ..DEFAULT_AUTONOMY };
        let rt = AgentRuntime { engine: &f.engine, recorder: &f.rec, model: &model, broker: &f.broker, max_steps: None, autonomy: Some(auto), on_applied: None };
        let cancel = CancellationToken::new();
        let broker = f.broker.clone();
        let tid = task.id.clone();
        tokio::spawn(async move {
            loop {
                if let Some((_, p)) = broker.pending().first().cloned() {
                    broker.decide(&tid, &p, Decision::Reject).unwrap();
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        });
        assert_eq!(rt.run(&task.id, "p", &cancel, vec![]).await, "completed");
        assert!(f.w.path().join("b.txt").is_file());
        assert!(!f.w.path().join("c.txt").exists()); // over the patch budget: asked, and rejected
        let evs = f.rec.events(&task.id).unwrap();
        assert!(evs.iter().any(|e| e.summary == "Auto-approved b.txt (autonomous mode)"));
        assert!(evs.iter().any(|e| e.summary.contains("needs approval: patch budget reached")));
        assert!(evs.iter().any(|e| e.kind == "approval.rejected"));
    }

    #[tokio::test]
    async fn stops_after_max_steps() {
        let f = fx();
        let task = f.rec.create_task("ws", None, None).unwrap();
        let model = ScriptedModel::new((0..3).map(|_| patch_turn("missing.txt", "x", "y")).collect());
        let rt = AgentRuntime { engine: &f.engine, recorder: &f.rec, model: &model, broker: &f.broker, max_steps: Some(2), autonomy: None, on_applied: None };
        assert_eq!(rt.run(&task.id, "p", &CancellationToken::new(), vec![]).await, "failed");
        let evs = f.rec.events(&task.id).unwrap();
        assert!(evs.iter().any(|e| e.kind == "patch.rejected-by-engine"));
        assert!(evs.iter().any(|e| e.summary == "Stopped after 2 steps without a final answer"));
    }
}
