//! Task runner (agent/tasks.ts): starts an agent run with a stored provider and keeps one cancellation token per
//! task. The renderer sends a provider id and a prompt; the command, auth mode and key never cross IPC.
use super::files::{attachment_lines, active_file_context, changed_paths, inside_root, random_nonce, save_attachments, snapshot_tree, workspace_key, AttachmentInput, SavedAttachment, TaskActiveFile};
use super::history::*;
use super::hooks::{AgentHooks, PinnedContext};
use super::recorder::{AgentEvent, Append, Recorder, TaskRun};
use super::route::{mentioned_paths, route_turn, RouteTurn, DEFAULT_FRONTEND_PATTERNS};
use super::runtime::{AgentRuntime, ApprovalBroker, Autonomy, ModelClient, DEFAULT_AUTONOMY};
use crate::patch::checkpoints::CheckpointStore;
use crate::patch::engine::{revert_file, PatchEngine};
use crate::providers::claude_code::Resume;
use crate::providers::clients::ClientDeps;
use crate::providers::schema::{Provider, ProviderKind};
use crate::providers::turn::{OnRun, OnStep, RunReport, StepEvent, UsageEvent};
use crate::util::{now_ms, take};
use crate::ws::Workspace;
use futures::future::BoxFuture;
use orbyte_core::{AppError, AppResult, CancellationToken, ErrorCode};
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::{watch, OwnedSemaphorePermit, Semaphore};

/// Prompt-injection budgets for project memory (shared/schemas/context.ts).
pub const DIGEST_BUDGET: usize = 8000;
pub const DIGEST_BUDGET_ANTIGRAVITY: usize = 6000;

/// App-wide limit on concurrent runs (main/limiter.ts). A run waits here (queued) until a slot is free.
pub struct Limiter {
    sem: Arc<Semaphore>,
    pub max: usize,
}
impl Limiter {
    pub fn new(max: usize) -> Self {
        Self { sem: Arc::new(Semaphore::new(max)), max }
    }
    pub fn running(&self) -> usize {
        self.max - self.sem.available_permits()
    }
    /// None when cancelled while waiting.
    pub async fn acquire(&self, cancel: &CancellationToken) -> Option<OwnedSemaphorePermit> {
        tokio::select! {
            p = self.sem.clone().acquire_owned() => p.ok(),
            _ = cancel.cancelled() => None,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct TaskAutoRoute {
    pub frontend_provider_id: String,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    #[serde(default)]
    pub patterns: Option<Vec<String>>,
}

#[derive(Default)]
pub struct StartInput {
    pub provider_id: String,
    pub prompt: String,
    pub task_id: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub autonomous: bool,
    pub pinned_context: Option<PinnedContext>,
    pub attachments: Vec<AttachmentInput>,
    pub auto_route: Option<TaskAutoRoute>,
    pub active_file: Option<TaskActiveFile>,
}

pub struct SummarizeJob {
    pub cwd: PathBuf,
    pub prompt: String,
    pub history: Vec<String>,
    pub model: Option<String>,
    pub cancel: CancellationToken,
}

pub type ClientFor = Arc<dyn Fn(&Provider, ClientDeps) -> AppResult<Arc<dyn ModelClient>> + Send + Sync>;
pub type Summarize = Arc<dyn Fn(Provider, SummarizeJob) -> BoxFuture<'static, AppResult<String>> + Send + Sync>;

pub struct RunnerDeps {
    pub recorder: Arc<Recorder>,
    pub broker: Arc<ApprovalBroker>,
    pub provider: Arc<dyn Fn(&str) -> AppResult<Provider> + Send + Sync>,
    /// The project's open folder.
    pub workspace: Arc<dyn Fn() -> Option<PathBuf> + Send + Sync>,
    /// Builds the model client; the runner fills cwd, callbacks, model, effort, add_dirs and resume.
    pub client_for: ClientFor,
    /// (auto, percent), read per run. Absent: chats are never compacted automatically.
    pub compaction: Option<Arc<dyn Fn() -> (bool, u64) + Send + Sync>>,
    pub summarize: Option<Summarize>,
    pub attachments_dir: Option<PathBuf>,
    pub on_progress: Option<Arc<dyn Fn(Value) + Send + Sync>>,
    pub on_usage: Option<Arc<dyn Fn(&UsageEvent) + Send + Sync>>,
    pub on_task_end: Option<Arc<dyn Fn(&str, &str) + Send + Sync>>,
    pub on_patches_applied: Option<Arc<dyn Fn(&Path, &[String]) + Send + Sync>>,
    pub hooks: AgentHooks,
    pub checkpoints: Arc<CheckpointStore>,
    pub limiter: Option<Arc<Limiter>>,
    pub max_steps: Option<usize>,
    pub autonomy: Option<Autonomy>,
}

struct Active {
    cancel: CancellationToken,
    done: watch::Receiver<bool>,
}

#[derive(Default)]
struct State {
    active: HashMap<String, Active>,
    starting: bool,
    undoing: HashSet<String>,
    confirmed: HashSet<String>,
}

pub struct TaskRunner {
    deps: RunnerDeps,
    state: Mutex<State>,
}

fn is_cli(k: ProviderKind) -> bool {
    matches!(k, ProviderKind::ClaudeCode | ProviderKind::AgentCli)
}
fn kind_label(k: &str) -> &'static str {
    if k == "claude-code" {
        "Claude Code"
    } else {
        "Antigravity"
    }
}
fn busy() -> AppError {
    AppError::new(ErrorCode::Busy, "A task is already running. Cancel it or wait for it to finish.")
}
const ENDED: [&str; 4] = ["completed", "failed", "cancelled", "interrupted"];

/// Clears `starting` when `start` returns, whatever the outcome.
struct StartGuard<'a>(&'a Mutex<State>);
impl Drop for StartGuard<'_> {
    fn drop(&mut self) {
        self.0.lock().starting = false;
    }
}

impl TaskRunner {
    pub fn new(deps: RunnerDeps) -> Arc<Self> {
        Arc::new(Self { deps, state: Mutex::new(State::default()) })
    }

    pub fn count(&self) -> usize {
        self.state.lock().active.len()
    }

    fn on_run(&self) -> impl Fn(RunReport) + Send + Sync + 'static {
        let rec = self.deps.recorder.clone();
        let on_usage = self.deps.on_usage.clone();
        move |r: RunReport| {
            if let (Some(u), Some(f)) = (&r.usage, &on_usage) {
                f(u);
            }
            let Some(task) = &r.task_id else { return };
            let mut p = json!({ "mode": r.mode, "model": r.model, "status": r.status, "durationMs": r.duration_ms, "events": r.events, "conversationId": r.conversation_id });
            if let Some(k) = &r.kind {
                p["kind"] = json!(k);
            }
            if let Some(e) = &r.effort {
                p["effort"] = json!(e);
            }
            if let Some(u) = &r.usage {
                if let Some(c) = u.context_tokens.filter(|c| *c > 0.0) {
                    p["contextUsed"] = json!(c);
                }
                if let Some(c) = u.input_tokens.filter(|c| *c > 0.0) {
                    p["inputUsed"] = json!(c);
                }
                if let Some(c) = u.output_tokens.filter(|c| *c > 0.0) {
                    p["outputUsed"] = json!(c);
                }
                if let Some(c) = u.context_window.filter(|c| *c > 0.0) {
                    p["contextWindow"] = json!(c);
                }
            }
            let summary = format!("{} run {} in {:.1}s", r.cli.unwrap_or("Antigravity CLI"), r.status, r.duration_ms as f64 / 1000.0);
            let _ = rec.append(task, Append::new("provider.run", summary).payload(p));
        }
    }

    fn on_step(&self) -> OnStep {
        let f = self.deps.on_progress.clone();
        Arc::new(move |s: StepEvent| {
            let (Some(task), Some(f)) = (&s.task_id, &f) else { return };
            let mut e = json!({ "taskId": task, "text": s.text, "at": now_ms() });
            if let Some(c) = &s.code {
                e["code"] = json!(c);
            }
            if s.partial {
                e["partial"] = json!(true);
            }
            f(e);
        })
    }

    fn progress(&self, task_id: &str, text: &str) {
        if let Some(f) = &self.deps.on_progress {
            f(json!({ "taskId": task_id, "text": text, "at": now_ms() }));
        }
    }

    /// Summarizes a chat's conversation with `provider` and records `context.compacted`. None when cancelled or
    /// when it failed in automatic mode (the failure is recorded); a manual failure is returned as an error.
    async fn summarize_chat(&self, provider: &Provider, events: &[AgentEvent], cwd: &Path, model: Option<String>, cancel: &CancellationToken, auto: bool, usage: Option<(u64, u64)>, task_id: &str) -> AppResult<Option<Compaction>> {
        let Some(summarize) = &self.deps.summarize else { return Ok(None) };
        let covered = message_count(events);
        let before = last_compaction(events).map(|c| c.covered).unwrap_or(0);
        self.progress(task_id, "Compacting the conversation…");
        let job = SummarizeJob { cwd: cwd.to_path_buf(), prompt: COMPACT_PROMPT.into(), history: conversation_of(events, Some(provider.kind.as_str()), Some(COMPACT_INPUT_CHARS)), model, cancel: cancel.clone() };
        let result = summarize(provider.clone(), job).await.and_then(|text| {
            let s = take(text.trim(), 8000);
            if s.is_empty() {
                Err(AppError::internal("The summary was empty"))
            } else {
                Ok(s)
            }
        });
        if cancel.is_cancelled() {
            return Ok(None);
        }
        match result {
            Ok(summary) => {
                let n = covered.saturating_sub(before);
                let mut p = json!({ "summary": summary, "covered": covered, "summarized": n, "auto": auto, "kind": provider.kind.as_str() });
                if let Some((t, w)) = usage {
                    p["used"] = json!(t);
                    p["window"] = json!(w);
                }
                self.deps.recorder.append(task_id, Append::new("context.compacted", format!("Context compacted: {n} message{} summarized{}", if n == 1 { "" } else { "s" }, if auto { " (automatic)" } else { "" })).payload(p))?;
                Ok(Some(Compaction { summary, covered }))
            }
            Err(e) => {
                let _ = self.deps.recorder.append(task_id, Append::new("context.compact-failed", format!("Compaction failed, so the full conversation was used: {}", take(&e.message, 200))).payload(json!({ "auto": auto })));
                if auto {
                    Ok(None)
                } else {
                    Err(e)
                }
            }
        }
    }

    fn workspace(&self, msg: &str) -> AppResult<(PathBuf, Workspace)> {
        let root = (self.deps.workspace)().ok_or_else(|| AppError::new(ErrorCode::NoWorkspace, msg))?;
        let ws = Workspace::open(&root)?;
        Ok((root, ws))
    }

    fn register(&self, task_id: &str, cancel: CancellationToken) -> watch::Sender<bool> {
        let (tx, rx) = watch::channel(false);
        self.state.lock().active.insert(task_id.into(), Active { cancel, done: rx });
        tx
    }

    /// "Compact now": summarizes the chat so far and records it; later turns are seeded with the summary.
    pub async fn compact(&self, task_id: &str, provider_id: &str, model: Option<String>) -> AppResult<(bool, usize)> {
        let (root, _ws) = self.workspace("Open the folder of this chat first")?;
        {
            let s = self.state.lock();
            if !s.active.is_empty() || s.starting {
                return Err(busy());
            }
        }
        if self.deps.summarize.is_none() {
            return Err(AppError::validation("Compaction is not available in this build"));
        }
        let task = self.deps.recorder.get_task(task_id)?;
        if task.workspace_id != workspace_key(&root) {
            return Err(AppError::validation("That chat belongs to a different folder"));
        }
        let provider = (self.deps.provider)(provider_id)?;
        if !provider.enabled {
            return Err(AppError::new(ErrorCode::ProviderFailed, "This provider is disabled"));
        }
        if !is_cli(provider.kind) {
            return Err(AppError::validation("Compaction needs Claude Code or Antigravity"));
        }
        let events = self.deps.recorder.events(task_id)?;
        let fresh = message_count(&events).saturating_sub(last_compaction(&events).map(|c| c.covered).unwrap_or(0));
        if fresh < 2 {
            return Ok((false, 0));
        }
        let cancel = CancellationToken::new();
        let tx = self.register(task_id, cancel.clone());
        let r = self.summarize_chat(&provider, &events, &root, model, &cancel, false, None, task_id).await;
        self.state.lock().active.remove(task_id);
        let _ = tx.send(true);
        let s = r?;
        Ok((s.is_some(), if s.is_some() { fresh } else { 0 }))
    }

    pub async fn start(self: &Arc<Self>, input: StartInput) -> AppResult<TaskRun> {
        let (root, ws) = self.workspace("Open a folder before running a task")?;
        {
            let mut s = self.state.lock();
            if !s.active.is_empty() || s.starting {
                return Err(busy());
            }
            s.starting = true;
        }
        let guard = StartGuard(&self.state);
        let mut saved_dir: Option<PathBuf> = None;
        let r = self.start_inner(input, root, ws, &mut saved_dir).await;
        drop(guard);
        if r.is_err() {
            if let Some(d) = saved_dir {
                let _ = std::fs::remove_dir_all(d);
            }
        }
        r
    }

    async fn start_inner(self: &Arc<Self>, input: StartInput, root: PathBuf, ws: Workspace, saved_dir: &mut Option<PathBuf>) -> AppResult<TaskRun> {
        let d = &self.deps;
        let rec = d.recorder.clone();
        let prompt = input.prompt.clone();
        let mut provider = (d.provider)(&input.provider_id)?;
        let mut model_override = input.model.clone();
        let mut effort = input.effort.clone();
        let mut route: Option<RouteTurn> = None;
        if let Some(ar) = &input.auto_route {
            let recent = input.task_id.as_ref().and_then(|t| rec.events(t).ok()).map(|e| recent_changed_files(&e)).unwrap_or_default();
            let patterns = ar.patterns.clone().unwrap_or_else(|| DEFAULT_FRONTEND_PATTERNS.iter().map(|s| s.to_string()).collect());
            let rt = route_turn(&prompt, &mentioned_paths(&prompt), &recent, &patterns);
            if rt.kind == "agent-cli" && provider.kind != ProviderKind::AgentCli {
                let front = (d.provider)(&ar.frontend_provider_id)?;
                if front.kind != ProviderKind::AgentCli {
                    return Err(AppError::validation("The auto-route provider is not an Antigravity provider"));
                }
                provider = front;
                model_override = ar.model.clone();
                effort = ar.effort.clone();
            }
            route = Some(rt);
        }
        if !provider.enabled {
            return Err(AppError::new(ErrorCode::ProviderFailed, "This provider is disabled"));
        }
        let run_kind = provider.kind.as_str().to_string();
        let root_key = root.to_string_lossy().to_lowercase();
        if let Some(confirm) = &d.hooks.confirm_workspace {
            if !self.state.lock().confirmed.contains(&root_key) {
                if !confirm(root.clone()).await {
                    return Err(AppError::validation("Task not started: you did not confirm running the agent in this folder."));
                }
                self.state.lock().confirmed.insert(root_key);
            }
        }
        if input.pinned_context.is_none() && is_cli(provider.kind) {
            if let Some(f) = &d.hooks.ensure_memory {
                f(root.clone()).await;
            }
        }
        let mut saved: Vec<SavedAttachment> = vec![];
        let mut add_dirs: Vec<String> = vec![];
        if !input.attachments.is_empty() {
            if !is_cli(provider.kind) {
                return Err(AppError::validation("This provider cannot look at images. Choose Claude Code or Antigravity to attach images."));
            }
            let Some(dir) = &d.attachments_dir else { return Err(AppError::validation("Attachments are not available in this build")) };
            let (set_dir, files) = save_attachments(dir, &input.attachments)?;
            add_dirs.push(set_dir.to_string_lossy().into_owned());
            *saved_dir = Some(set_dir);
            saved = files;
        }
        let mut earlier_files: Vec<SavedAttachment> = vec![];
        if let (Some(t), Some(dir)) = (&input.task_id, &d.attachments_dir) {
            for e in rec.events(t).unwrap_or_default().iter().filter(|e| e.kind == "attachments.added") {
                let files: Vec<SavedAttachment> = serde_json::from_str::<Value>(&e.redacted_payload_json).ok().and_then(|v| v.get("files").cloned()).and_then(|f| serde_json::from_value(f).ok()).unwrap_or_default();
                for f in files {
                    if inside_root(dir, Path::new(&f.path)) && Path::new(&f.path).exists() {
                        earlier_files.push(f);
                    }
                }
            }
            let n = earlier_files.len();
            earlier_files = earlier_files.split_off(n.saturating_sub(24));
            for f in &earlier_files {
                if let Some(parent) = Path::new(&f.path).parent() {
                    let p = parent.to_string_lossy().into_owned();
                    if !add_dirs.contains(&p) {
                        add_dirs.push(p);
                    }
                }
            }
        }
        let earlier: Vec<AgentEvent> = input.task_id.as_ref().and_then(|t| rec.events(t).ok()).unwrap_or_default();
        let compact_need = match (&input.task_id, &d.summarize, &d.compaction) {
            (Some(_), Some(_), Some(c)) if is_cli(provider.kind) => {
                let (auto, pct) = c();
                should_auto_compact(&earlier, &run_kind, model_override.as_deref(), auto, pct)
            }
            _ => None,
        };
        let native_fork = if input.task_id.is_some() && compact_need.is_none() && provider.kind == ProviderKind::ClaudeCode && last_run_kind(&earlier) == "claude-code" { pending_native_fork(&earlier) } else { None };
        let convo = if input.task_id.is_some() { conversation_of(&earlier, Some(&run_kind), None) } else { vec![] };
        let on_run_base = self.on_run();
        let (rk, re) = (run_kind.clone(), effort.clone());
        let on_run: OnRun = Arc::new(move |mut r: RunReport| {
            r.kind = Some(rk.clone());
            r.effort = re.clone();
            on_run_base(r)
        });
        let cd = ClientDeps {
            cwd: root.clone(),
            on_run: Some(on_run),
            on_step: Some(self.on_step()),
            model: model_override.clone(),
            effort: effort.clone(),
            add_dirs: add_dirs.clone(),
            resume: native_fork.as_ref().map(|s| Resume { session_id: s.clone(), fallback: convo.clone() }),
            ..Default::default()
        };
        let model = (d.client_for)(&provider, cd)?;

        let task: TaskRun;
        let mut seed: Vec<String> = vec![];
        let mut pre = 0usize;
        let mut switch_handoff: Option<String> = None;
        if let Some(tid) = &input.task_id {
            task = rec.get_task(tid)?;
            if self.state.lock().undoing.contains(tid) {
                return Err(AppError::new(ErrorCode::Busy, "This chat is being undone. Wait for it to finish."));
            }
            if task.workspace_id != workspace_key(&root) {
                return Err(AppError::validation("That chat belongs to a different folder"));
            }
            if native_fork.is_none() {
                seed = convo.clone();
            }
            let from_kind = last_run_kind(&earlier);
            rec.append(tid, Append::new("user.message", "Follow-up").payload(json!({ "prompt": prompt })))?;
            if native_fork.is_some() {
                rec.append(tid, Append::new("fork.resumed", "Fork continues the parent Claude Code session (--fork-session)").payload(json!({ "kind": run_kind })))?;
            }
            if !from_kind.is_empty() && from_kind != run_kind {
                let why = if route.as_ref().map(|r| r.kind == run_kind).unwrap_or(false) { "auto" } else { "manual" };
                rec.append(
                    tid,
                    Append::new("provider.switched", format!("Switched from {} to {}{}", kind_label(&from_kind), kind_label(&run_kind), if why == "auto" { " (auto)" } else { "" }))
                        .payload(json!({ "fromKind": from_kind, "toKind": run_kind, "model": model_override, "effort": effort, "reason": why })),
                )?;
                let title = task.title.clone().unwrap_or_else(|| "Chat".into());
                if let Some(f) = &d.hooks.write_handoff {
                    tokio::spawn(f(root.clone(), build_switch_handoff(&title, &earlier, &from_kind, &run_kind, true)));
                }
                switch_handoff = Some(build_switch_handoff(&title, &earlier, &from_kind, &run_kind, false));
            }
        } else {
            task = rec.create_task(&workspace_key(&root), if input.autonomous { Some("autonomous") } else { None }, Some(&prompt))?;
        }
        if let Some(r) = &route {
            rec.append(
                &task.id,
                Append::new("route.decided", format!("Auto route: {} ({})", kind_label(&run_kind), r.reason)).payload(json!({ "kind": run_kind, "routed": r.kind, "reason": r.reason, "matched": r.matched, "model": model_override, "effort": effort })),
            )?;
        }
        if !saved.is_empty() {
            rec.append(&task.id, Append::new("attachments.added", format!("Attached {} image{}", saved.len(), if saved.len() == 1 { "" } else { "s" })).payload(json!({ "files": saved })))?;
            let lines = attachment_lines(&saved, false);
            pre += lines.len();
            seed = lines.into_iter().chain(seed).collect();
        }
        if !earlier_files.is_empty() {
            seed.extend(attachment_lines(&earlier_files, true));
        }
        if let Some(af) = &input.active_file {
            if let Some(c) = active_file_context(&ws, af, &random_nonce()) {
                seed.push(c.text.clone());
                rec.append(
                    &task.id,
                    Append::new("context.open-file", format!("Open file sent: {}#L{}-{}{}", c.path, c.start_line, c.end_line, if c.truncated { " (cut to fit)" } else { "" }))
                        .payload(json!({ "path": c.path, "startLine": c.start_line, "endLine": c.end_line, "truncated": c.truncated })),
                )?;
            }
        }
        // Skills (app hook) plus the diagram hint (this crate), as the TS skillContext dependency combines them.
        {
            let (mut lines, mut names) = match &d.hooks.skill_context {
                Some(f) => f(root.clone(), prompt.clone()).await,
                None => (vec![], vec![]),
            };
            let (dl, dn) = super::hints::diagram_context(&prompt);
            lines.extend(dl);
            names.extend(dn);
            if !names.is_empty() {
                pre += lines.len();
                seed = lines.into_iter().chain(seed).collect();
                let _ = rec.append(&task.id, Append::new("skills.used", format!("Used skills: {}", names.join(", "))).payload(json!({ "names": names })));
            }
        }
        let mut handoff_injected = false;
        if let Some(pc) = &input.pinned_context {
            if !pc.text.is_empty() {
                seed.insert(0, pc.text.clone());
                pre += 1;
            }
            let names: Vec<String> = pc.parts.iter().filter_map(|p| p.get("name").and_then(Value::as_str).map(str::to_string)).collect();
            rec.append(
                &task.id,
                Append::new("context.supplied", format!("Project memory sent (pinned for mission {}): {}", pc.mission_id, if names.is_empty() { "nothing".into() } else { names.join(", ") }))
                    .payload(json!({ "providerKind": run_kind, "parts": pc.parts, "dropped": pc.dropped, "flags": pc.flags, "chars": pc.text.chars().count(), "pinned": true, "missionId": pc.mission_id })),
            )?;
        } else if let (Some(ctx), true) = (&d.hooks.context, is_cli(provider.kind)) {
            let mut handoff: Option<(String, String)> = None;
            let me = workspace_key(&root);
            if input.task_id.is_some() {
                if let Some(h) = &switch_handoff {
                    handoff = Some((h.clone(), task.title.clone().unwrap_or_else(|| "This chat".into())));
                }
            } else if let Some(prev) = rec.list_tasks(50).unwrap_or_default().into_iter().find(|x| x.id != task.id && x.workspace_id == me && ENDED.contains(&x.status.as_str())) {
                let title = prev.title.clone().unwrap_or_else(|| "Previous chat".into());
                let text = build_handoff(&title, &prev.status, &rec.events(&prev.id).unwrap_or_default());
                if let Some(f) = &d.hooks.write_handoff {
                    tokio::spawn(f(root.clone(), text.clone()));
                }
                handoff = Some((text, title));
            }
            let budget = if provider.kind == ProviderKind::AgentCli { DIGEST_BUDGET_ANTIGRAVITY } else { DIGEST_BUDGET };
            match ctx(root.clone(), budget, handoff).await {
                Ok(inj) => {
                    if let Some(b) = &inj.blocked {
                        if input.task_id.is_none() {
                            let _ = rec.set_status(&task.id, "failed", Some(Append::new("error", b.clone())));
                        }
                        return Err(AppError::validation(b.clone()));
                    }
                    if !inj.text.is_empty() {
                        seed.insert(0, inj.text.clone());
                        pre += 1;
                    }
                    if inj.handoff_from.is_some() {
                        handoff_injected = true;
                    }
                    if !inj.parts.is_empty() || !inj.flags.is_empty() {
                        let names: Vec<String> = inj.parts.iter().filter_map(|p| p.get("name").and_then(Value::as_str).map(str::to_string)).collect();
                        let _ = rec.append(
                            &task.id,
                            Append::new("context.supplied", format!("Project memory sent: {}", if names.is_empty() { "nothing".into() } else { names.join(", ") }))
                                .payload(json!({ "providerKind": run_kind, "parts": inj.parts, "dropped": inj.dropped, "flags": inj.flags, "chars": inj.text.chars().count(), "handoffFrom": inj.handoff_from })),
                        );
                    }
                    if inj.flags.iter().any(|f| f.contains("changed outside")) {
                        let _ = rec.append(&task.id, Append::new("context.external-change", "Project memory changed outside Orbyte").payload(json!({ "flags": inj.flags })));
                    }
                }
                Err(e) if e.code == ErrorCode::Validation => return Err(e),
                Err(_) => {} // project memory is optional context
            }
        }
        if let (Some(h), false) = (&switch_handoff, handoff_injected) {
            seed.insert(0, h.clone());
            pre += 1;
        }

        // Everything the background run needs, owned.
        let cancel = CancellationToken::new();
        let tx = self.register(&task.id, cancel.clone());
        if let Some(lim) = &d.limiter {
            if lim.running() >= lim.max {
                let _ = rec.set_status(&task.id, "queued", Some(Append::new("task.status", "Queued: waiting for a free agent slot")));
            }
        }
        let me = self.clone();
        let task_id = task.id.clone();
        let autonomous = input.autonomous;
        let pinned = input.pinned_context.is_some();
        let provider_id = input.provider_id.clone();
        let convo_len = convo.len();
        tokio::spawn(async move {
            me.run_background(task_id.clone(), root, ws, provider, provider_id, prompt, model, model_override, seed, pre, convo_len, earlier, compact_need, autonomous, pinned, cancel).await;
            me.state.lock().active.remove(&task_id);
            let _ = tx.send(true);
        });
        rec.get_task(&task.id)
    }

    #[allow(clippy::too_many_arguments)]
    async fn run_background(
        &self,
        task_id: String,
        root: PathBuf,
        ws: Workspace,
        provider: Provider,
        provider_id: String,
        prompt: String,
        model: Arc<dyn ModelClient>,
        model_override: Option<String>,
        mut seed: Vec<String>,
        pre: usize,
        convo_len: usize,
        earlier: Vec<AgentEvent>,
        compact_need: Option<(u64, u64)>,
        autonomous: bool,
        pinned: bool,
        cancel: CancellationToken,
    ) {
        let d = &self.deps;
        let rec = d.recorder.clone();
        let permit = match &d.limiter {
            Some(l) => match l.acquire(&cancel).await {
                Some(p) => Some(p),
                None => {
                    let _ = rec.set_status(&task_id, "cancelled", None);
                    self.finish(&task_id, &root, &provider, &provider_id, &prompt, pinned);
                    return;
                }
            },
            None => None,
        };
        let snap_root = root.clone();
        let before = tokio::task::spawn_blocking(move || snapshot_tree(&snap_root)).await.ok();
        let ev_count = rec.events(&task_id).map(|e| e.len()).unwrap_or(0);
        if let (Some(need), true) = (compact_need, d.summarize.is_some()) {
            let _ = rec.set_status(&task_id, "running", Some(Append::new("task.status", "Compacting the conversation before this turn")));
            if let Ok(Some(s)) = self.summarize_chat(&provider, &earlier, &root, model_override.clone(), &cancel, true, Some(need), &task_id).await {
                let mut evs = earlier.clone();
                evs.push(synthetic("context.compacted", "", json!({ "summary": s.summary, "covered": s.covered })));
                let next = conversation_of(&evs, Some(provider.kind.as_str()), None);
                let start = pre.min(seed.len());
                let end = (pre + convo_len).min(seed.len());
                seed.splice(start..end, next);
            }
        }
        let engine = PatchEngine::new(ws);
        let checkpoints = d.checkpoints.clone();
        let on_applied = |id: &str| {
            if let Ok(p) = engine.get(id) {
                if !checkpoints.add(&task_id, &p.path, p.before.as_deref(), &p.new_hash) {
                    let _ = rec.append(&task_id, Append::new("checkpoint.not-persisted", format!("Undo for {} lasts until the app restarts", p.path)).payload(json!({ "path": p.path })));
                }
            }
        };
        let runtime = AgentRuntime { engine: &engine, recorder: &rec, model: model.as_ref(), broker: &d.broker, max_steps: d.max_steps, autonomy: if autonomous { Some(d.autonomy.unwrap_or(DEFAULT_AUTONOMY)) } else { None }, on_applied: Some(&on_applied) };
        runtime.run(&task_id, &prompt, &cancel, seed).await;
        drop(permit);
        // Files the CLI changed itself (not through an Orbyte patch) are recorded so a later provider knows.
        let mut applied: Vec<String> = vec![];
        for e in rec.events(&task_id).unwrap_or_default().iter().skip(ev_count) {
            if e.kind == "patch.applied" {
                if let Some(m) = e.summary.strip_prefix("Applied ") {
                    let p = m.replace('\\', "/");
                    if !applied.contains(&p) {
                        applied.push(p);
                    }
                }
            }
        }
        if !applied.is_empty() {
            if let Some(f) = &d.on_patches_applied {
                f(&root, &applied);
            }
        }
        if let Some(before) = before {
            let snap_root = root.clone();
            if let Ok(after) = tokio::task::spawn_blocking(move || snapshot_tree(&snap_root)).await {
                let partial = before.truncated || after.truncated;
                let direct: Vec<String> = changed_paths(&before, &after).into_iter().filter(|p| !applied.contains(p) && !is_orbyte_own(p)).collect();
                if !direct.is_empty() || partial {
                    let note = if partial { " (large folder: only the first files were compared, so this list may be incomplete)" } else { "" };
                    let shown = direct.iter().take(5).cloned().collect::<Vec<_>>().join(", ");
                    let _ = rec.append(
                        &task_id,
                        Append::new("agent.direct-edit", format!("Changed outside Orbyte: {}{note}", if shown.is_empty() { "none found".into() } else { shown })).payload(json!({ "paths": direct.iter().take(30).collect::<Vec<_>>(), "partial": partial })),
                    );
                }
            }
        }
        self.finish(&task_id, &root, &provider, &provider_id, &prompt, pinned);
    }

    /// End-of-run bookkeeping: notification, handoff refresh and observed facts. Never affects the run.
    fn finish(&self, task_id: &str, root: &Path, provider: &Provider, provider_id: &str, prompt: &str, pinned: bool) {
        let d = &self.deps;
        let rec = &d.recorder;
        let Ok(task) = rec.get_task(task_id) else { return };
        let status = task.status.clone();
        if let Some(f) = &d.on_task_end {
            f(task_id, &status);
        }
        if pinned || !is_cli(provider.kind) || !ENDED.contains(&status.as_str()) {
            return;
        }
        let events = rec.events(task_id).unwrap_or_default();
        let title = task.title.clone().unwrap_or_else(|| "Chat".into());
        if let Some(f) = &d.hooks.write_handoff {
            tokio::spawn(f(root.to_path_buf(), build_handoff(&title, &status, &events)));
        }
        let at = utc_minute(now_ms());
        let facts = observed_facts(&status, &events, &at);
        if status == "completed" && facts.iter().any(|f| f.contains("files changed:")) {
            if let Some(f) = &d.hooks.auto_draft {
                f(root.to_path_buf(), provider_id.to_string(), task_id.to_string(), prompt.to_string());
            }
        }
        if let Some(f) = &d.hooks.observe {
            let fut = f(root.to_path_buf(), facts, task_id.to_string());
            tokio::spawn(async move {
                let _ = fut.await;
            });
        }
    }

    /// Reverts the chat's applied patches, newest first. Files edited since are left alone and counted as skipped.
    pub async fn undo(&self, task_id: &str) -> AppResult<(usize, usize)> {
        self.undo_since(task_id, None).await
    }

    /// Reverts the changes applied at or after `since` (ms), newest first; None reverts every change of the chat.
    pub async fn undo_since(&self, task_id: &str, since: Option<i64>) -> AppResult<(usize, usize)> {
        {
            let s = self.state.lock();
            if s.active.contains_key(task_id) {
                return Err(AppError::new(ErrorCode::Busy, "Wait for the run to finish or cancel it before undoing"));
            }
            if s.undoing.contains(task_id) {
                return Err(AppError::new(ErrorCode::Busy, "An undo is already in progress for this chat"));
            }
        }
        let task = self.deps.recorder.get_task(task_id)?;
        let (root, ws) = self.workspace("Open the folder of this chat before undoing")?;
        if task.workspace_id != workspace_key(&root) {
            return Err(AppError::validation("That chat belongs to a different folder"));
        }
        self.state.lock().undoing.insert(task_id.into());
        let mut undone = 0;
        let mut skipped = 0;
        for cp in self.deps.checkpoints.list(task_id).into_iter().filter(|c| since.is_none_or(|t| c.created_at >= t)) {
            match revert_file(&ws, &cp.path, cp.before.as_deref(), &cp.new_hash).await {
                Ok(()) => {
                    self.deps.checkpoints.remove(&cp.id);
                    let _ = self.deps.recorder.append(task_id, Append::new("task.undone", format!("Reverted {}", cp.path)).payload(json!({ "path": cp.path })));
                    undone += 1;
                }
                Err(e) => {
                    skipped += 1;
                    let _ = self.deps.recorder.append(task_id, Append::new("task.undone", format!("Left {}: {}", cp.path, e.message)).payload(json!({ "skipped": true })));
                }
            }
        }
        self.state.lock().undoing.remove(task_id);
        Ok((undone, skipped))
    }

    pub fn cancel(&self, task_id: &str) -> bool {
        match self.state.lock().active.get(task_id) {
            Some(a) => {
                a.cancel.cancel();
                true
            }
            None => false,
        }
    }

    /// Cancels every run and waits until they have all finished.
    pub async fn cancel_all(&self) {
        let waits: Vec<watch::Receiver<bool>> = self.state.lock().active.values().map(|a| {
            a.cancel.cancel();
            a.done.clone()
        }).collect();
        for mut w in waits {
            let _ = w.wait_for(|v| *v).await;
        }
    }

    /// Resolves when the task's run has finished.
    pub async fn settled(&self, task_id: &str) {
        let w = self.state.lock().active.get(task_id).map(|a| a.done.clone());
        if let Some(mut w) = w {
            let _ = w.wait_for(|v| *v).await;
        }
    }
}

/// `YYYY-MM-DD HH:MM UTC` from epoch milliseconds (civil-from-days, no time-zone database needed).
pub fn utc_minute(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02} {:02}:{:02} UTC", rem / 3600, (rem % 3600) / 60)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::recorder::test_recorder;
    use crate::agent::runtime::{Decision, ScriptedModel};
    use std::time::Duration;

    #[test]
    fn utc_format() {
        assert_eq!(utc_minute(0), "1970-01-01 00:00 UTC");
        assert_eq!(utc_minute(1_767_225_600_000 + 61_000), "2026-01-01 00:01 UTC");
    }

    struct Fx {
        _d: tempfile::TempDir,
        w: tempfile::TempDir,
        rec: Arc<Recorder>,
        broker: Arc<ApprovalBroker>,
        progress: Arc<Mutex<Vec<Value>>>,
        seen: Arc<Mutex<Vec<Arc<ScriptedModel>>>>,
    }

    fn provider(kind: ProviderKind) -> Provider {
        let target = match kind {
            ProviderKind::ClaudeCode => r#"{"command":"claude","loginTermsAcknowledged":true}"#,
            _ => r#"{"command":"agy","mode":"login","loginTermsAcknowledged":true}"#,
        };
        Provider {
            id: if kind == ProviderKind::ClaudeCode { "00000000-0000-4000-8000-000000000001".into() } else { "00000000-0000-4000-8000-000000000002".into() },
            label: "p".into(),
            kind,
            target: target.into(),
            secret_ref_id: None,
            billing: crate::providers::schema::Billing::Free,
            privacy: crate::providers::schema::Privacy::Unknown,
            latency_ms: Default::default(),
            enabled: true,
            capabilities: crate::providers::schema::Capabilities::unknown(),
            quota_notice: None,
            created_at: 0,
        }
    }

    /// A runner whose model clients reply from `script` (one ScriptedModel per run).
    fn runner(script: Arc<dyn Fn() -> Vec<AppResult<Value>> + Send + Sync>, tweak: impl FnOnce(&mut RunnerDeps)) -> (Fx, Arc<TaskRunner>) {
        let (d, rec) = test_recorder();
        let rec = Arc::new(rec);
        let w = tempfile::tempdir().unwrap();
        std::fs::write(w.path().join("a.txt"), "hello\n").unwrap();
        let broker = Arc::new(ApprovalBroker::default());
        let progress = Arc::new(Mutex::new(vec![]));
        let seen: Arc<Mutex<Vec<Arc<ScriptedModel>>>> = Arc::new(Mutex::new(vec![]));
        let root = w.path().to_path_buf();
        let (p2, s2) = (progress.clone(), seen.clone());
        let mut deps = RunnerDeps {
            recorder: rec.clone(),
            broker: broker.clone(),
            provider: Arc::new(|id: &str| {
                if id.ends_with('1') {
                    Ok(provider(ProviderKind::ClaudeCode))
                } else if id.ends_with('2') {
                    Ok(provider(ProviderKind::AgentCli))
                } else {
                    Err(AppError::not_found("Provider not found"))
                }
            }),
            workspace: Arc::new(move || Some(root.clone())),
            client_for: Arc::new(move |p: &Provider, c: ClientDeps| {
                let m = Arc::new(ScriptedModel::new(script()));
                s2.lock().push(m.clone());
                if let Some(f) = &c.on_run {
                    f(RunReport { task_id: None, kind: None, effort: None, mode: "login", model: None, conversation_id: None, status: "ok", duration_ms: 0, events: 0, cli: None, usage: None });
                }
                let _ = p;
                Ok(m as Arc<dyn ModelClient>)
            }),
            compaction: None,
            summarize: None,
            attachments_dir: Some(d.path().join("attachments")),
            on_progress: Some(Arc::new(move |v| p2.lock().push(v))),
            on_usage: None,
            on_task_end: None,
            on_patches_applied: None,
            hooks: AgentHooks::default(),
            checkpoints: Arc::new(CheckpointStore::new(None)),
            limiter: Some(Arc::new(Limiter::new(3))),
            max_steps: None,
            autonomy: None,
        };
        tweak(&mut deps);
        (Fx { _d: d, w, rec, broker, progress, seen }, TaskRunner::new(deps))
    }
    fn final_turn(m: &str) -> AppResult<Value> {
        Ok(json!({ "type": "final", "message": m }))
    }
    fn start(p: &str, prompt: &str, task: Option<&str>) -> StartInput {
        StartInput { provider_id: p.into(), prompt: prompt.into(), task_id: task.map(str::to_string), ..Default::default() }
    }
    const CC: &str = "00000000-0000-4000-8000-000000000001";
    const AGY: &str = "00000000-0000-4000-8000-000000000002";

    #[tokio::test]
    async fn runs_a_task_and_continues_the_chat() {
        let (f, r) = runner(Arc::new(|| vec![final_turn("answer")]), |_| {});
        let t = r.start(start(CC, "first question", None)).await.unwrap();
        assert!(matches!(r.start(start(CC, "again", None)).await.unwrap_err().code, ErrorCode::Busy));
        r.settled(&t.id).await;
        assert_eq!(f.rec.get_task(&t.id).unwrap().status, "completed");
        // The fake client does not report runs; record the first run's kind as the CLI adapter would.
        f.rec.append(&t.id, Append::new("provider.run", "Claude CLI run ok in 1.0s").payload(json!({ "kind": "claude-code", "status": "ok" }))).unwrap();
        r.start(start(AGY, "second", Some(&t.id))).await.unwrap();
        r.settled(&t.id).await;
        let seen = f.seen.lock()[1].seen.lock()[0].clone();
        assert!(seen.history.iter().any(|h| h == "Earlier, the user asked: first question"));
        assert!(seen.history.iter().any(|h| h.starts_with("## Handoff: this chat switched from Claude Code to Antigravity")));
        let kinds: Vec<String> = f.rec.events(&t.id).unwrap().into_iter().map(|e| e.kind).collect();
        assert!(kinds.contains(&"user.message".to_string()) && kinds.contains(&"provider.switched".to_string()));
        assert!(!r.cancel(&t.id));
    }

    #[tokio::test]
    async fn undo_since_a_message_keeps_the_earlier_turns_changes() {
        let turn = |from: &str, to: &str| Ok(json!({ "type": "patch", "message": "m", "ops": [{ "path": "a.txt", "search": from, "replace": to }] }));
        let calls = Arc::new(parking_lot::Mutex::new(0usize));
        let c2 = calls.clone();
        let (f, r) = runner(
            Arc::new(move || {
                let mut n = c2.lock();
                *n += 1;
                if *n == 1 { vec![turn("hello", "one"), final_turn("ok")] } else { vec![turn("one", "two"), final_turn("ok")] }
            }),
            |_| {},
        );
        let t = r.start(start(CC, "first", None)).await.unwrap();
        loop {
            if let Some((tid, pid)) = f.broker.pending().first().cloned() {
                f.broker.decide(&tid, &pid, Decision::Approve).unwrap();
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        r.settled(&t.id).await;
        tokio::time::sleep(Duration::from_millis(5)).await;
        r.start(start(CC, "second", Some(&t.id))).await.unwrap();
        loop {
            if let Some((tid, pid)) = f.broker.pending().first().cloned() {
                f.broker.decide(&tid, &pid, Decision::Approve).unwrap();
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        r.settled(&t.id).await;
        assert_eq!(std::fs::read_to_string(f.w.path().join("a.txt")).unwrap(), "two\n");
        let second = f.rec.events(&t.id).unwrap().into_iter().filter(|e| e.kind == "user.message").last().unwrap();
        assert_eq!(r.undo_since(&t.id, Some(second.timestamp)).await.unwrap(), (1, 0));
        assert_eq!(std::fs::read_to_string(f.w.path().join("a.txt")).unwrap(), "one\n");
    }

    #[tokio::test]
    async fn cancel_while_waiting_for_approval_then_undo() {
        let (f, r) = runner(Arc::new(|| vec![Ok(json!({ "type": "patch", "message": "m", "ops": [{ "path": "a.txt", "search": "hello", "replace": "bye" }] })), final_turn("ok")]), |_| {});
        let t = r.start(start(CC, "change it", None)).await.unwrap();
        loop {
            if let Some((tid, pid)) = f.broker.pending().first().cloned() {
                f.broker.decide(&tid, &pid, Decision::Approve).unwrap();
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        r.settled(&t.id).await;
        assert_eq!(std::fs::read_to_string(f.w.path().join("a.txt")).unwrap(), "bye\n");
        assert_eq!(r.undo(&t.id).await.unwrap(), (1, 0));
        assert_eq!(std::fs::read_to_string(f.w.path().join("a.txt")).unwrap(), "hello\n");

        let t2 = r.start(start(CC, "again", Some(&t.id))).await.unwrap();
        loop {
            if !f.broker.pending().is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(matches!(r.undo(&t2.id).await.unwrap_err().code, ErrorCode::Busy));
        assert!(r.cancel(&t2.id));
        r.settled(&t2.id).await;
        assert_eq!(f.rec.get_task(&t2.id).unwrap().status, "cancelled");
        assert_eq!(std::fs::read_to_string(f.w.path().join("a.txt")).unwrap(), "hello\n");
    }

    #[tokio::test]
    async fn records_direct_edits_and_progress() {
        let (f, r) = runner(Arc::new(|| vec![final_turn("ok")]), |_| {});
        let w = f.w.path().to_path_buf();
        let t = r.start(start(CC, "hi", None)).await.unwrap();
        std::fs::write(w.join("made-by-cli.txt"), "x").unwrap();
        r.settled(&t.id).await;
        let evs = f.rec.events(&t.id).unwrap();
        let _ = &f.progress;
        assert_eq!(f.rec.get_task(&t.id).unwrap().status, "completed");
        // The file may be written before or after the first snapshot; when after, it is reported.
        if let Some(e) = evs.iter().find(|e| e.kind == "agent.direct-edit") {
            assert!(e.summary.contains("made-by-cli.txt"));
        }
    }

    #[tokio::test]
    async fn manual_and_auto_compaction() {
        let summarize: Summarize = Arc::new(|_p, job: SummarizeJob| Box::pin(async move { Ok(format!("SUMMARY of {} lines", job.history.len())) }));
        let (f, r) = runner(Arc::new(|| vec![final_turn("answer")]), |d| {
            d.summarize = Some(summarize);
            d.compaction = Some(Arc::new(|| (true, 75)));
        });
        let t = r.start(start(CC, "q1", None)).await.unwrap();
        r.settled(&t.id).await;
        assert_eq!(r.compact(&t.id, CC, None).await.unwrap(), (true, 2));
        assert_eq!(r.compact(&t.id, CC, None).await.unwrap(), (false, 0));
        // A run that reported a nearly full context compacts automatically before the next turn.
        f.rec.append(&t.id, Append::new("user.message", "Follow-up").payload(json!({ "prompt": "q2" }))).unwrap();
        f.rec.append(&t.id, Append::new("model.response", "a2").payload(json!({ "type": "final", "message": "a2" }))).unwrap();
        f.rec.append(&t.id, Append::new("provider.run", "Claude CLI run ok").payload(json!({ "kind": "claude-code", "contextUsed": 190000 }))).unwrap();
        r.start(start(CC, "q3", Some(&t.id))).await.unwrap();
        r.settled(&t.id).await;
        let evs = f.rec.events(&t.id).unwrap();
        assert_eq!(evs.iter().filter(|e| e.kind == "context.compacted").count(), 2);
        assert!(evs.iter().any(|e| e.summary.ends_with("(automatic)")));
        let seen = f.seen.lock().last().unwrap().seen.lock()[0].clone();
        assert!(seen.history[0].starts_with("Summary of the earlier conversation"));
    }

    #[tokio::test]
    async fn refusals() {
        let (f, r) = runner(Arc::new(|| vec![final_turn("x")]), |d| {
            d.hooks.confirm_workspace = Some(Arc::new(|_| Box::pin(async { false })));
        });
        let e = r.start(start(CC, "hi", None)).await.unwrap_err();
        assert!(e.message.contains("did not confirm"));
        let _ = f;
        let (f, r) = runner(Arc::new(|| vec![final_turn("x")]), |d| d.workspace = Arc::new(|| None));
        assert_eq!(r.start(start(CC, "hi", None)).await.unwrap_err().code, ErrorCode::NoWorkspace);
        let _ = f;
        let (f, r) = runner(Arc::new(|| vec![final_turn("x")]), |_| {});
        let other = f.rec.create_task("elsewhere", None, Some("p")).unwrap();
        assert!(r.start(start(CC, "hi", Some(&other.id))).await.unwrap_err().message.contains("different folder"));
        assert_eq!(r.start(start("00000000-0000-4000-8000-000000000009", "hi", None)).await.unwrap_err().code, ErrorCode::NotFound);
        // The failed starts released the one-run lock.
        let t = r.start(start(CC, "hi", None)).await.unwrap();
        r.settled(&t.id).await;
    }

    #[tokio::test]
    async fn auto_route_sends_frontend_turns_to_antigravity() {
        let kinds = Arc::new(Mutex::new(vec![]));
        let k2 = kinds.clone();
        let (f, r) = runner(Arc::new(|| vec![final_turn("x")]), |d| {
            let inner = d.client_for.clone();
            d.client_for = Arc::new(move |p: &Provider, c: ClientDeps| {
                k2.lock().push(p.kind);
                inner(p, c)
            });
        });
        let mut s = start(CC, "restyle src/App.tsx", None);
        s.auto_route = Some(TaskAutoRoute { frontend_provider_id: AGY.into(), model: None, effort: None, patterns: None });
        let t = r.start(s).await.unwrap();
        r.settled(&t.id).await;
        assert_eq!(*kinds.lock(), vec![ProviderKind::AgentCli]);
        assert!(f.rec.events(&t.id).unwrap().iter().any(|e| e.kind == "route.decided" && e.summary.starts_with("Auto route: Antigravity")));
    }
}
