//! Connects the mission runner to the app: one service per project. Each worker is one agent run whose working folder
//! is the node's git worktree: through the app's agent task runner when the app installs `MissionDeps::step` (a
//! recorded task per step, as in TS), else one ModelRunner call. The worktree is isolation for review, not a sandbox.
use super::dag::{check_parsed, NodeState, PlanCheck};
use super::plan::{parse_plan, AgentKind, Effort, MissionNode, MissionPlan, MissionRouting, RoutingMode};
use super::route::{route_node, route_plan, Fallback, NodeRoute, RouteSource};
use super::runner::{MissionResult, MissionRunner, RunWorker, WorkerContext};
use super::worktree::{GitWorktrees, MergeResult, WorktreeManager};
use crate::context::injection::{DIGEST_BUDGET, DIGEST_BUDGET_ANTIGRAVITY};
use crate::{clip_chars, validation};
use orbyte_core::{AppError, AppResult, Ctx, ErrorCode, ModelRequest, Services};
use parking_lot::{Mutex, RwLock};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::oneshot;

pub type WorktreeFactory = Arc<dyn Fn(PathBuf, PathBuf) -> Arc<dyn WorktreeManager> + Send + Sync>;

/// One mission step for the app's agent task runner (TS `runnerFor(ws).start(...)`).
pub struct StepRequest {
    pub project_id: String,
    pub provider_id: String,
    pub prompt: String,
    /// The step's git worktree.
    pub cwd: PathBuf,
    pub model: Option<String>,
    /// "low" | "medium" | "high" | "xhigh" | "max".
    pub effort: Option<String>,
    /// Project memory pinned for the whole mission: (text, part names, mission id).
    pub pinned: Option<(String, Vec<String>, String)>,
}

/// A started step: its task id now, its final status ("completed", "failed", "cancelled", ...) later.
pub struct StepRun {
    pub task_id: String,
    pub done: futures::future::BoxFuture<'static, String>,
}

pub type StepRunner = Arc<dyn Fn(StepRequest, orbyte_core::CancellationToken) -> futures::future::BoxFuture<'static, AppResult<StepRun>> + Send + Sync>;
/// Adds a `route.fallback` record to a task: (task id, info).
pub type RecordFallback = Arc<dyn Fn(&str, Value) + Send + Sync>;

/// One project check run in a step's worktree (Proof Mode's result, trimmed).
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct CheckOutcome {
    pub id: String,
    /// "passed" | "failed" | "skipped" | "unverified".
    pub state: String,
    /// The end of its output (already redacted by the runner).
    pub evidence: String,
}
/// Runs the named checks (npm scripts) in a folder.
pub type CheckRunner = Arc<dyn Fn(PathBuf, Vec<String>) -> futures::future::BoxFuture<'static, Vec<CheckOutcome>> + Send + Sync>;

/// Seams: a fake worktree manager and a fixed worker cap (tests); the agent task runner for steps and the project
/// check runner (the app).
#[derive(Clone, Default)]
pub struct MissionDeps {
    pub worktrees: Option<WorktreeFactory>,
    pub max_concurrency: Option<usize>,
    pub step: Option<StepRunner>,
    pub record_fallback: Option<RecordFallback>,
    pub checks: Option<CheckRunner>,
}

/// What happened after a step's agent finished: its checks, the fixes it was asked for, and the second opinion.
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StepVerify {
    /// "checking" | "fixing" | "reviewing" while it runs; absent when finished.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phase: Option<String>,
    pub checks: Vec<CheckState>,
    /// "passed" | "failed" | "incomplete" | "unavailable" (no check runner) once checks ran.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verdict: Option<String>,
    pub fixes: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub review: Option<ReviewNote>,
}
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct CheckState {
    pub id: String,
    pub state: String,
}
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct ReviewNote {
    /// The reviewing agent: "claude-code" | "agent-cli"; absent when no review ran.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub by: Option<String>,
    /// "ok" | "changes" | "unclear" | "skipped".
    pub verdict: String,
    pub notes: String,
}

/// The step settings that apply after each agent run.
#[derive(Debug, Clone, Default)]
struct VerifyCfg {
    checks: Vec<String>,
    fix_attempts: u32,
    review: bool,
}

const FIX_EVIDENCE_CHARS: usize = 3000;
const REVIEW_PATCH_CHARS: usize = 40_000;

/// The prompt that sends failing checks back to the step's agent.
pub fn fix_prompt(node: &MissionNode, failed: &[CheckOutcome]) -> String {
    let mut s = format!(
        "You are continuing this step: {}\n\nIts task was:\n{}\n\nThe project's checks now fail in this folder:\n",
        clip_chars(&node.title, 120),
        clip_chars(&node.prompt, 2000)
    );
    for c in failed {
        let ev = c.evidence.chars().rev().take(FIX_EVIDENCE_CHARS).collect::<String>().chars().rev().collect::<String>();
        s.push_str(&format!("\n### npm run {} (failed)\n```\n{}\n```\n", c.id, ev));
    }
    s.push_str("\nFix the code so these checks pass, staying within the task. Do not delete, skip or weaken tests or checks to make them pass.");
    s
}

/// The second-opinion prompt for the other agent (it gets the diff as text and runs isolated, without tools).
pub fn review_prompt(node: &MissionNode, patch: &str, truncated: bool) -> String {
    format!(
        "You are reviewing a change another coding agent made for this task:\n{}\n{}\n\nThe diff{}:\n```diff\n{}\n```\n\nLook for bugs, missed requirements, security problems and broken edge cases. Ignore style. Your first line must be exactly `VERDICT: OK` if the change is ready, or `VERDICT: CHANGES` if something must be fixed. Then list at most 8 short bullets, each naming the file and the problem.",
        clip_chars(&node.title, 120),
        clip_chars(&node.prompt, 2000),
        if truncated || patch.chars().count() > REVIEW_PATCH_CHARS { " (cut to fit)" } else { "" },
        clip_chars(patch, REVIEW_PATCH_CHARS)
    )
}

/// "ok" | "changes" | "unclear", from the reviewer's reply, plus the notes after the verdict line (clipped).
pub fn parse_review(reply: &str) -> (String, String) {
    let mut verdict = "unclear".to_string();
    let mut notes = vec![];
    for line in reply.lines() {
        let t = line.trim().trim_matches('`').trim();
        let up = t.to_ascii_uppercase();
        if verdict == "unclear" && up.starts_with("VERDICT:") {
            let v = up["VERDICT:".len()..].trim().to_string();
            verdict = if v.starts_with("OK") { "ok" } else if v.starts_with("CHANGES") { "changes" } else { "unclear" }.into();
            continue;
        }
        if !t.is_empty() {
            notes.push(t.to_string());
        }
    }
    (verdict, clip_chars(&notes.join("\n"), 1500))
}

/// The fix prompt for issues the reviewer found.
pub fn review_fix_prompt(node: &MissionNode, notes: &str) -> String {
    format!(
        "You are continuing this step: {}\n\nIts task was:\n{}\n\nA second agent reviewed your change and found these problems:\n{}\n\nFix the real problems. If a point is wrong, leave the code as it is.",
        clip_chars(&node.title, 120),
        clip_chars(&node.prompt, 2000),
        clip_chars(notes, 1500)
    )
}

fn verdict_of(c: &[CheckOutcome]) -> &'static str {
    if c.iter().any(|c| c.state == "failed") {
        "failed"
    } else if !c.is_empty() && c.iter().all(|c| c.state == "passed") {
        "passed"
    } else {
        "incomplete"
    }
}

pub fn set_mission_deps(services: &Services, deps: MissionDeps) {
    *services.singleton("missions:deps", || RwLock::new(MissionDeps::default())).write() = deps;
}
fn deps(services: &Services) -> MissionDeps {
    services.singleton("missions:deps", || RwLock::new(MissionDeps::default())).read().clone()
}

/// The decision a step waits for after an Antigravity failure. None = give up.
#[derive(Debug, Clone)]
pub struct FallbackDecision {
    pub model: Option<String>,
    pub effort: Option<Effort>,
}

#[derive(Clone)]
struct Targets {
    routing: Option<MissionRouting>,
    mission_kind: AgentKind,
    provider_id: String,
    /// The first enabled connected provider of each kind: runs a step the user set to that agent when the plan's
    /// routing names no provider for it (so any step can be put on any connected agent).
    connected: Vec<(AgentKind, String)>,
}
impl Targets {
    fn provider_for(&self, kind: AgentKind) -> Option<String> {
        self.planned_for(kind).or_else(|| self.connected.iter().find(|(k, _)| *k == kind).map(|(_, id)| id.clone()))
    }
    fn planned_for(&self, kind: AgentKind) -> Option<String> {
        match &self.routing {
            Some(r) if r.mode != RoutingMode::Off => match kind {
                AgentKind::AgentCli => r.frontend.as_ref().and_then(|f| f.provider_id.clone()),
                AgentKind::ClaudeCode => r.default.as_ref().and_then(|d| d.provider_id.clone()).or_else(|| (self.mission_kind == AgentKind::ClaudeCode).then(|| self.provider_id.clone())),
            },
            _ => (kind == self.mission_kind).then(|| self.provider_id.clone()),
        }
    }
}

struct Pinned {
    text: String,
    parts: Vec<String>,
    at: i64,
}

#[derive(Default)]
struct Inner {
    results: HashMap<String, MissionResult>,
    live: HashSet<String>,
    current: Option<Arc<MissionRunner>>,
    pinned: HashMap<String, Pinned>,
    routes: HashMap<String, BTreeMap<String, NodeRoute>>,
    fallbacks: HashMap<String, oneshot::Sender<Option<FallbackDecision>>>,
    targets: HashMap<String, Targets>,
    recovered: Option<PathBuf>,
    /// "missionId/nodeId" -> the running step's task id.
    tasks: HashMap<String, String>,
    /// "missionId/nodeId" -> checks, fixes and review after the step's run.
    verify: HashMap<String, StepVerify>,
}

pub struct MissionService {
    project_id: String,
    base_dir: PathBuf,
    state_dir: PathBuf,
    inner: Mutex<Inner>,
}

/// Workers that may run at once: when every step declares ownedPaths (checkPlan already rejects overlapping
/// unordered steps), independent steps run side by side, up to the plan's concurrency (at most 3); otherwise one.
pub fn mission_workers(plan: &MissionPlan) -> usize {
    if plan.nodes.len() > 1 && plan.nodes.iter().all(|n| !n.owned_paths.is_empty()) {
        (plan.concurrency.min(super::plan::MISSION_HARD_CAP) as usize).max(1)
    } else {
        1
    }
}

pub fn service(ctx: &Ctx) -> Arc<MissionService> {
    let map = ctx.services.singleton("missions:services", || Mutex::new(HashMap::<String, Arc<MissionService>>::new()));
    let mut m = map.lock();
    m.entry(ctx.project_id.clone())
        .or_insert_with(|| {
            let ud = &ctx.services.user_data;
            Arc::new(MissionService { project_id: ctx.project_id.clone(), base_dir: ud.join("mission-worktrees").join(&ctx.project_id), state_dir: ud.join("missions").join(&ctx.project_id), inner: Mutex::new(Inner::default()) })
        })
        .clone()
}

fn kind_of(services: &Services, id: &str) -> Option<String> {
    crate::provider(services, id).map(|p| p.kind)
}

fn plan_or_err(plan: &Value) -> AppResult<MissionPlan> {
    let p = parse_plan(plan).map_err(|e| validation(format!("Invalid mission plan: {}", e.join(" "))))?;
    match check_parsed(p) {
        PlanCheck::Ok { plan, .. } => Ok(plan),
        PlanCheck::Err(e) => Err(validation(format!("Invalid mission plan: {}", e.join(" ")))),
    }
}

fn kind_label(k: AgentKind) -> &'static str {
    k.label()
}

impl MissionService {
    fn manager(&self, services: &Services, root: &Path) -> Arc<dyn WorktreeManager> {
        match deps(services).worktrees {
            Some(f) => f(root.to_path_buf(), self.base_dir.clone()),
            None => Arc::new(GitWorktrees::new(root.to_path_buf(), self.base_dir.clone())),
        }
    }

    fn persist(&self, r: &MissionResult) {
        let f = self.state_dir.join(format!("{}.json", r.mission_id));
        let tmp = self.state_dir.join(format!("{}.json.tmp", r.mission_id));
        let _ = std::fs::create_dir_all(&self.state_dir).and_then(|_| std::fs::write(&tmp, r.to_json().to_string())).and_then(|_| std::fs::rename(&tmp, &f));
    }

    fn view(&self, inner: &Inner, id: &str, r: &MissionResult) -> Value {
        let mut nodes = Map::new();
        for (k, n) in &r.nodes {
            let mut o = json!({ "state": n.state, "attempts": n.attempts, "changed": n.changed });
            if let Some(e) = &n.error {
                o["error"] = json!(e);
            }
            if let Some(t) = &n.tree {
                o["branch"] = json!(t.branch);
            }
            if n.merged == Some(true) {
                o["merged"] = json!(true);
            }
            if let Some(t) = inner.tasks.get(&format!("{id}/{k}")) {
                o["taskId"] = json!(t);
            }
            if let Some(route) = inner.routes.get(id).and_then(|m| m.get(k)) {
                o["route"] = serde_json::to_value(route).unwrap_or(Value::Null);
            }
            if let Some(v) = inner.verify.get(&format!("{id}/{k}")) {
                o["verify"] = serde_json::to_value(v).unwrap_or(Value::Null);
            }
            nodes.insert(k.clone(), o);
        }
        let mut v = json!({ "missionId": id, "running": inner.live.contains(id), "nodes": nodes });
        if let Some(p) = inner.pinned.get(id) {
            v["memory"] = json!({ "parts": p.parts, "pinnedAt": p.at });
        }
        v
    }

    fn node(&self, inner: &Inner, mission_id: &str, node_id: &str) -> AppResult<(MissionResult, super::runner::NodeResult)> {
        let r = inner.results.get(mission_id).ok_or_else(|| AppError::not_found("Unknown mission or step"))?;
        let n = r.node(node_id).ok_or_else(|| AppError::not_found("Unknown mission or step"))?;
        Ok((r.clone(), n.clone()))
    }

    /// After a restart: load saved missions, mark interrupted steps, keep finished worktrees for review.
    pub async fn recover(&self, ctx: &Ctx) {
        let Some(root) = ctx.services.root(&ctx.project_id) else { return };
        {
            let mut i = self.inner.lock();
            if i.recovered.as_ref() == Some(&root) {
                return;
            }
            i.recovered = Some(root.clone());
        }
        let rr = MissionRunner::idle(self.manager(&ctx.services, &root));
        let Ok(rd) = std::fs::read_dir(&self.state_dir) else { return };
        let mut files: Vec<String> = rd.filter_map(Result::ok).map(|e| e.file_name().to_string_lossy().to_string()).filter(|f| f.ends_with(".json")).collect();
        files.sort();
        for f in files {
            let Ok(text) = std::fs::read_to_string(self.state_dir.join(&f)) else { continue };
            let Some(prev) = serde_json::from_str::<Value>(&text).ok().as_ref().and_then(MissionResult::from_json) else { continue };
            if self.inner.lock().results.contains_key(&prev.mission_id) || format!("{}.json", prev.mission_id) != f {
                continue;
            }
            let (mut result, leftovers) = rr.recover(&prev).await;
            let on_disk: HashSet<String> = leftovers.into_iter().map(|t| t.node_id).collect();
            // A finished step whose worktree is gone can no longer be reviewed or merged.
            for (id, n) in result.nodes.iter_mut() {
                if n.tree.is_some() && !on_disk.contains(id) {
                    n.tree = None;
                }
            }
            self.persist(&result);
            self.inner.lock().results.insert(result.mission_id.clone(), result);
        }
    }

    pub async fn list(&self, ctx: &Ctx) -> Value {
        self.recover(ctx).await;
        let i = self.inner.lock();
        let mut ids: Vec<&String> = i.results.keys().collect();
        ids.sort_by(|a, b| b.cmp(a));
        Value::Array(ids.into_iter().map(|id| self.view(&i, id, &i.results[id])).collect())
    }

    pub async fn review(&self, ctx: &Ctx, mission_id: &str, node_id: &str) -> AppResult<Value> {
        let (_, n) = self.node(&self.inner.lock(), mission_id, node_id)?;
        let tree = match (&n.state, &n.tree) {
            (NodeState::Done, Some(t)) => t.clone(),
            _ => return Err(validation("This step has no changes to review.")),
        };
        let (patch, truncated) = self.manager(&ctx.services, &ctx.root()?).diff(&tree).await?;
        Ok(json!({ "patch": patch, "truncated": truncated, "changed": n.changed }))
    }

    /// Merges one finished step into the checkout WITHOUT committing. Needs a native yes; never overwrites local edits.
    pub async fn apply(&self, ctx: &Ctx, mission_id: &str, node_id: &str) -> AppResult<MergeResult> {
        let (_, n) = {
            let i = self.inner.lock();
            let x = self.node(&i, mission_id, node_id)?;
            if i.live.contains(mission_id) {
                return Err(AppError::busy("Wait for the mission to finish."));
            }
            x
        };
        let tree = match (&n.state, &n.tree) {
            (NodeState::Done, Some(t)) => t.clone(),
            _ => return Err(validation("This step has no changes to merge.")),
        };
        if n.merged == Some(true) {
            return Err(validation("This step was already merged."));
        }
        let detail = format!("Step \"{node_id}\" changed {} file(s). They are merged into your working tree and left uncommitted so you can review and commit them. If they touch files you have edited, or conflict, nothing is changed.", n.changed.len());
        if !crate::confirm(ctx, "question", "Merge step into your project?", &detail, "Continue").await {
            return Ok(MergeResult::refused("declined", vec![]));
        }
        let wt = self.manager(&ctx.services, &ctx.root()?);
        wt.commit_all(&tree, &format!("Orbyte mission {mission_id}: {node_id}")).await?;
        let res = wt.merge_into_primary(&tree, &n.changed).await?;
        if res.is_merged() {
            let snapshot = {
                let mut i = self.inner.lock();
                let r = i.results.get_mut(mission_id).ok_or_else(|| AppError::not_found("Unknown mission or step"))?;
                if let Some(x) = r.node_mut(node_id) {
                    x.merged = Some(true);
                }
                r.clone()
            };
            self.persist(&snapshot);
        }
        Ok(res)
    }

    /// Deletes a mission's worktrees and branches after a native yes. Merged changes in the checkout are untouched.
    pub async fn discard(&self, ctx: &Ctx, mission_id: &str) -> AppResult<Value> {
        {
            let i = self.inner.lock();
            let first = i.results.get(mission_id).and_then(|r| r.nodes.first().map(|n| n.0.clone())).unwrap_or_default();
            self.node(&i, mission_id, &first)?;
            if i.live.contains(mission_id) {
                return Err(AppError::busy("Cancel the mission first."));
            }
        }
        let detail = "Removes each worker folders and branches. Changes not yet merged into your project are lost. Merged changes stay.";
        if !crate::confirm(ctx, "question", "Delete mission worktrees?", detail, "Continue").await {
            return Ok(json!({ "removed": 0 }));
        }
        let removed = MissionRunner::idle(self.manager(&ctx.services, &ctx.root()?)).cleanup(mission_id).await?;
        let snapshot = {
            let mut i = self.inner.lock();
            let r = i.results.get_mut(mission_id).ok_or_else(|| AppError::not_found("Unknown mission or step"))?;
            for (_, n) in r.nodes.iter_mut() {
                n.tree = None;
            }
            r.clone()
        };
        self.persist(&snapshot);
        Ok(json!({ "removed": removed }))
    }

    pub async fn start(self: &Arc<Self>, ctx: &Ctx, provider_id: &str, plan: &Value) -> AppResult<Value> {
        let root = ctx.services.root(&ctx.project_id).ok_or_else(|| AppError::new(ErrorCode::NoWorkspace, "Open a folder before starting a mission"))?;
        if !self.inner.lock().live.is_empty() {
            return Err(AppError::busy("A mission is already running. Cancel it or wait for it to finish."));
        }
        let plan = plan_or_err(plan)?;
        let wt = self.manager(&ctx.services, &root);
        let pf = wt.preflight().await?;
        if !pf.is_repo {
            return Err(validation("Missions need a git repository."));
        }
        if !pf.has_commit {
            return Err(validation("Missions need at least one commit."));
        }
        let d = deps(&ctx.services);
        let workers = d.max_concurrency.unwrap_or_else(|| mission_workers(&plan));
        let dirty = &pf.primary_dirty;
        let mut after = vec![];
        if !plan.checks.is_empty() {
            after.push(format!("runs npm run {} in its worktree (your node_modules is linked in while they run) and asks the agent to fix failures, up to {} time(s)", plan.checks.join(", "), plan.fix_attempts));
        }
        if plan.review {
            after.push("the other connected agent reviews the diff".to_string());
        }
        let after = if after.is_empty() { String::new() } else { format!("After each step, Orbyte {}.\n", after.join("; then ")) };
        let detail = format!(
            "{}: {} step(s), {}, each in its own git worktree outside this project.\n{}\n{}\n{}A worktree isolates changes for review; it is not a sandbox. Agents can still run commands and reach the network. Nothing is merged until you review it.",
            clip_chars(&plan.title, 120),
            plan.nodes.len(),
            if workers > 1 { format!("up to {workers} agents at once") } else { "one agent at a time".into() },
            root.display(),
            after,
            if dirty.is_empty() { String::new() } else { format!("Uncommitted files are NOT in the workers' copy ({}): {}\n\n", dirty.len(), dirty.iter().take(5).cloned().collect::<Vec<_>>().join(", ")) }
        );
        if !crate::confirm(ctx, "question", "Start a mission?", &detail, "Start mission").await {
            return Err(validation("Mission not started: you did not confirm."));
        }
        // Routing: each step's agent is decided now; the providers it names must be connected and of the right kind.
        let services = ctx.services.clone();
        let mission_kind = if kind_of(&services, provider_id).as_deref() == Some("agent-cli") { AgentKind::AgentCli } else { AgentKind::ClaudeCode };
        let connected = crate::providers(&services)
            .into_iter()
            .filter(|p| p.enabled)
            .filter_map(|p| match p.kind.as_str() {
                "claude-code" => Some((AgentKind::ClaudeCode, p.id)),
                "agent-cli" => Some((AgentKind::AgentCli, p.id)),
                _ => None,
            })
            .collect();
        let targets = Targets { routing: plan.routing.clone(), mission_kind, provider_id: provider_id.to_string(), connected };
        let planned = route_plan(&plan.nodes, plan.routing.as_ref(), mission_kind);
        for (id, r) in &planned {
            let Some(pid) = targets.provider_for(r.kind) else {
                return Err(validation(format!("Step {id} is routed to {}, but the plan names no provider for it.", kind_label(r.kind))));
            };
            let k = kind_of(&services, &pid);
            if k.as_deref() != Some(r.kind.as_str()) {
                return Err(validation(format!("Step {id} is routed to {}, but that provider is {}.", kind_label(r.kind), k.as_deref().unwrap_or("not connected"))));
            }
        }
        let pin = if plan.context {
            match kind_of(&services, provider_id).as_deref() {
                Some(k @ ("claude-code" | "agent-cli")) => {
                    let budget = if k == "agent-cli" { DIGEST_BUDGET_ANTIGRAVITY } else { DIGEST_BUDGET };
                    let inj = crate::context::handlers::injection_for(&services, &root, Some(budget));
                    if let Some(b) = inj.blocked {
                        return Err(validation(format!("Mission not started: project memory is blocked ({b}). Fix it in the Memory panel or start the mission with context off.")));
                    }
                    Some(Pinned { text: inj.text, parts: inj.parts.into_iter().map(|p| p.name).collect(), at: crate::now_ms() })
                }
                _ => None,
            }
        } else {
            None
        };
        let mission_id = format!("m{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
        {
            let mut i = self.inner.lock();
            i.routes.insert(mission_id.clone(), planned);
            i.targets.insert(mission_id.clone(), targets.clone());
            if let Some(p) = pin {
                i.pinned.insert(mission_id.clone(), p);
            }
        }
        let cfg = VerifyCfg { checks: plan.checks.clone(), fix_attempts: plan.fix_attempts, review: plan.review };
        let run_worker = self.worker(services.clone(), mission_id.clone(), plan.nodes.clone(), targets, cfg, root.clone(), wt.clone());
        let me = self.clone();
        let mid = mission_id.clone();
        let save: super::runner::Save = Arc::new(move |r: &MissionResult| {
            me.inner.lock().results.insert(mid.clone(), r.clone());
            me.persist(r);
        });
        let runner = MissionRunner::new(wt, run_worker, Some(save), Some(workers));
        {
            let mut i = self.inner.lock();
            i.current = Some(runner.clone());
            i.results.insert(mission_id.clone(), MissionResult::new(&mission_id, &plan));
            i.live.insert(mission_id.clone());
        }
        let me = self.clone();
        let mid = mission_id.clone();
        tokio::spawn(async move {
            if let Ok(r) = runner.run(&mid, &plan).await {
                me.persist(&r);
                me.inner.lock().results.insert(mid.clone(), r);
            }
            me.inner.lock().live.remove(&mid);
        });
        Ok(json!({ "missionId": mission_id }))
    }

    #[allow(clippy::too_many_arguments)]
    fn worker(self: &Arc<Self>, services: Arc<Services>, mission_id: String, nodes: Vec<MissionNode>, targets: Targets, cfg: VerifyCfg, root: PathBuf, wt: Arc<dyn WorktreeManager>) -> RunWorker {
        let me = self.clone();
        Arc::new(move |w: WorkerContext| {
            let (me, services, mission_id, targets, cfg, root, wt) = (me.clone(), services.clone(), mission_id.clone(), targets.clone(), cfg.clone(), root.clone(), wt.clone());
            let node = nodes.iter().find(|n| n.id == w.node_id).cloned();
            Box::pin(async move {
                let Some(node) = node else { return Err("Unknown step".to_string()) };
                let key = format!("{mission_id}/{}", node.id);
                let last_task: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
                let run_on = |route: NodeRoute, prompt: String| {
                    let (me, services, targets, w_path, cancel, mid, nid) = (me.clone(), services.clone(), targets.clone(), w.tree.path.clone(), w.cancel.clone(), mission_id.clone(), node.id.clone());
                    let (key, last_task) = (key.clone(), last_task.clone());
                    async move {
                        let Some(pid) = targets.provider_for(route.kind) else {
                            return Err(format!("No {} provider for step {nid}", kind_label(route.kind)));
                        };
                        // The app's agent task runner: a recorded task per step, with the route's model and effort.
                        if let Some(step) = deps(&services).step {
                            let pinned = me.inner.lock().pinned.get(&mid).map(|p| (p.text.clone(), p.parts.clone(), mid.clone()));
                            let effort = route.effort.and_then(|e| serde_json::to_value(e).ok()).and_then(|v| v.as_str().map(str::to_string));
                            let req = StepRequest { project_id: me.project_id.clone(), provider_id: pid, prompt, cwd: PathBuf::from(w_path), model: route.model.clone(), effort, pinned };
                            let run = step(req, cancel.clone()).await.map_err(|e| e.message)?;
                            me.inner.lock().tasks.insert(key.clone(), run.task_id.clone());
                            *last_task.lock() = Some(run.task_id.clone());
                            let status = run.done.await;
                            me.inner.lock().tasks.remove(&key);
                            return Ok(if cancel.is_cancelled() && status != "completed" { "cancelled".to_string() } else { status });
                        }
                        let pin = me.inner.lock().pinned.get(&mid).map(|p| p.text.clone()).filter(|t| !t.is_empty());
                        let prompt = match pin {
                            Some(p) => format!("{p}\n\n{prompt}"),
                            None => prompt,
                        };
                        let req = ModelRequest { provider: Some(pid), prompt, cwd: Some(PathBuf::from(w_path)), isolated: false, model: route.model.clone() };
                        let r = services.models().complete(req, cancel.clone()).await;
                        Ok(match r {
                            Ok(_) => "completed",
                            Err(_) if cancel.is_cancelled() => "cancelled",
                            Err(_) => "failed",
                        }
                        .to_string())
                    }
                };
                let route = me.inner.lock().routes.get(&mission_id).and_then(|m| m.get(&node.id)).cloned();
                let route = route.unwrap_or_else(|| route_node(&node, targets.routing.as_ref(), targets.mission_kind));
                let s = run_on(route.clone(), w.prompt.clone()).await?;
                let used = if s == "completed" {
                    route
                } else {
                let error = format!("Agent run {s}");
                // Antigravity failed: ASK FIRST. The step pauses until the user picks "Retry on Claude Code" or gives up.
                if route.kind != AgentKind::AgentCli || s == "cancelled" || w.cancel.is_cancelled() || targets.provider_for(AgentKind::ClaudeCode).is_none() {
                    return Err(error);
                }
                let fallback = Fallback { from: AgentKind::AgentCli, error: clip_chars(&error, 400), at: crate::now_ms() };
                let (tx, rx) = oneshot::channel();
                {
                    let mut i = me.inner.lock();
                    if let Some(r) = i.routes.get_mut(&mission_id).and_then(|m| m.get_mut(&node.id)) {
                        r.awaiting_fallback = Some(true);
                        r.fallback = Some(fallback.clone());
                    }
                    i.fallbacks.insert(key.clone(), tx);
                }
                let decision = tokio::select! {
                    d = rx => d.ok().flatten(),
                    _ = w.cancel.cancelled() => None,
                };
                {
                    let mut i = me.inner.lock();
                    i.fallbacks.remove(&key);
                    if let Some(r) = i.routes.get_mut(&mission_id).and_then(|m| m.get_mut(&node.id)) {
                        r.awaiting_fallback = Some(false);
                    }
                }
                let Some(decision) = decision.filter(|_| !w.cancel.is_cancelled()) else {
                    return Err(format!("{error} (Antigravity; not retried)"));
                };
                let retry = NodeRoute {
                    kind: AgentKind::ClaudeCode,
                    model: decision.model,
                    effort: decision.effort,
                    reason: clip_chars(&format!("retry on Claude Code after Antigravity failed ({error})"), 300),
                    matched: vec![],
                    source: RouteSource::Locked,
                    awaiting_fallback: Some(false),
                    fallback: Some(fallback),
                };
                me.inner.lock().routes.entry(mission_id.clone()).or_default().insert(node.id.clone(), retry.clone());
                let s2 = run_on(retry.clone(), w.prompt.clone()).await?;
                if let (Some(t), Some(rec)) = (last_task.lock().clone(), deps(&services).record_fallback) {
                    rec(&t, json!({ "nodeId": node.id, "missionId": mission_id, "fromKind": "agent-cli", "error": error }));
                }
                if s2 != "completed" {
                    return Err(format!("Agent run {s2} (retried on Claude Code)"));
                }
                retry
                };

                // ---- after the run: checks (with fixes) and a second opinion ----
                if cfg.checks.is_empty() && !cfg.review {
                    return Ok(());
                }
                let tree_path = PathBuf::from(&w.tree.path);
                let mut rec = StepVerify::default();
                let save = |rec: &StepVerify| {
                    me.inner.lock().verify.insert(key.clone(), rec.clone());
                };
                let mut reviewed = false;
                loop {
                    if w.cancel.is_cancelled() {
                        rec.phase = None;
                        save(&rec);
                        return Err("Agent run cancelled".into());
                    }
                    if !cfg.checks.is_empty() {
                        match deps(&services).checks {
                            None => rec.verdict = Some("unavailable".into()),
                            Some(runner) => {
                                rec.phase = Some("checking".into());
                                save(&rec);
                                let outcomes = {
                                    let _link = super::worktree::link_node_modules(&root, &tree_path).await;
                                    runner(tree_path.clone(), cfg.checks.clone()).await
                                };
                                rec.checks = outcomes.iter().map(|c| CheckState { id: c.id.clone(), state: c.state.clone() }).collect();
                                let verdict = verdict_of(&outcomes);
                                rec.verdict = Some(verdict.into());
                                if verdict == "failed" {
                                    if rec.fixes >= cfg.fix_attempts {
                                        break; // the work is kept; the step shows its checks failing
                                    }
                                    rec.fixes += 1;
                                    rec.phase = Some("fixing".into());
                                    save(&rec);
                                    let failed: Vec<CheckOutcome> = outcomes.into_iter().filter(|c| c.state == "failed").collect();
                                    let s = run_on(used.clone(), fix_prompt(&node, &failed)).await?;
                                    if s != "completed" {
                                        rec.phase = None;
                                        save(&rec);
                                        return Err(format!("Fix attempt {} {s}", rec.fixes));
                                    }
                                    continue;
                                }
                            }
                        }
                    }
                    if cfg.review && !reviewed {
                        reviewed = true;
                        let other = if used.kind == AgentKind::ClaudeCode { AgentKind::AgentCli } else { AgentKind::ClaudeCode };
                        let pid = targets.provider_for(other).filter(|p| kind_of(&services, p).as_deref() == Some(other.as_str()));
                        let Some(pid) = pid else {
                            rec.review = Some(ReviewNote { by: None, verdict: "skipped".into(), notes: format!("{} is not connected, so no second opinion.", kind_label(other)) });
                            break;
                        };
                        rec.phase = Some("reviewing".into());
                        save(&rec);
                        let (patch, truncated) = wt.diff(&w.tree).await.map_err(|e| e.message)?;
                        if patch.trim().is_empty() {
                            rec.review = Some(ReviewNote { by: None, verdict: "skipped".into(), notes: "The step changed nothing to review.".into() });
                            break;
                        }
                        let req = ModelRequest { provider: Some(pid), prompt: review_prompt(&node, &patch, truncated), cwd: Some(tree_path.clone()), isolated: true, model: None };
                        let (verdict, notes) = match services.models().complete(req, w.cancel.clone()).await {
                            Ok(reply) => parse_review(&reply),
                            Err(e) => ("unclear".to_string(), clip_chars(&format!("The review did not finish: {}", e.message), 300)),
                        };
                        rec.review = Some(ReviewNote { by: Some(other.as_str().into()), verdict: verdict.clone(), notes: notes.clone() });
                        if verdict == "changes" && rec.fixes < cfg.fix_attempts {
                            rec.fixes += 1;
                            rec.phase = Some("fixing".into());
                            save(&rec);
                            let s = run_on(used.clone(), review_fix_prompt(&node, &notes)).await?;
                            if s != "completed" {
                                rec.phase = None;
                                save(&rec);
                                return Err(format!("Fix attempt {} {s}", rec.fixes));
                            }
                            continue; // re-run the checks on the fixed code
                        }
                    }
                    break;
                }
                rec.phase = None;
                save(&rec);
                Ok(())
            })
        })
    }

    /// Where each step of a plan would run, and why.
    pub fn route(&self, services: &Services, plan: &Value, provider_id: Option<&str>) -> AppResult<Value> {
        let plan = plan_or_err(plan)?;
        let kind = if provider_id.and_then(|p| kind_of(services, p)).as_deref() == Some("agent-cli") { AgentKind::AgentCli } else { AgentKind::ClaudeCode };
        let routes = route_plan(&plan.nodes, plan.routing.as_ref(), kind);
        Ok(json!({ "nodes": routes }))
    }

    /// Per-step override: a pending step is locked to the agent; a step paused after an Antigravity failure retries on
    /// Claude Code (the only retry offered) or, with None, gives up.
    pub fn set_node_agent(&self, mission_id: &str, node_id: &str, agent: Option<(AgentKind, Option<String>, Option<Effort>)>) -> AppResult<Value> {
        let mut i = self.inner.lock();
        let (r, n) = self.node(&i, mission_id, node_id)?;
        let key = format!("{mission_id}/{node_id}");
        if i.fallbacks.contains_key(&key) {
            if agent.as_ref().is_some_and(|a| a.0 != AgentKind::ClaudeCode) {
                return Err(validation("After an Antigravity failure the step can only be retried on Claude Code."));
            }
            if let Some(tx) = i.fallbacks.remove(&key) {
                let _ = tx.send(agent.map(|a| FallbackDecision { model: a.1, effort: a.2 }));
            }
            return Ok(self.view(&i, mission_id, &r));
        }
        if !i.live.contains(mission_id) || n.state != NodeState::Pending {
            return Err(validation("Only a step that has not started yet (or one waiting after an Antigravity failure) can change agent."));
        }
        let Some((kind, model, effort)) = agent else { return Err(validation("Choose an agent for the step.")) };
        if i.targets.get(mission_id).and_then(|t| t.provider_for(kind)).is_none() {
            return Err(validation(format!("This mission has no {} provider in its routing.", kind_label(kind))));
        }
        let route = NodeRoute { kind, model, effort, reason: "chosen for this step".into(), matched: vec![], source: RouteSource::Locked, awaiting_fallback: None, fallback: None };
        i.routes.entry(mission_id.into()).or_default().insert(node_id.into(), route);
        Ok(self.view(&i, mission_id, &r))
    }

    pub fn status(&self, mission_id: &str) -> AppResult<Value> {
        let i = self.inner.lock();
        let r = i.results.get(mission_id).ok_or_else(|| AppError::not_found("Unknown mission"))?;
        Ok(self.view(&i, mission_id, r))
    }

    pub fn cancel(&self, mission_id: &str) -> Value {
        let i = self.inner.lock();
        let cancelled = i.live.contains(mission_id) && i.current.as_ref().is_some_and(|c| c.cancel(mission_id));
        json!({ "cancelled": cancelled })
    }

    pub fn active(&self) -> usize {
        self.inner.lock().live.len()
    }
}


#[cfg(test)]
mod targets_tests {
    use super::*;

    #[test]
    fn a_step_set_to_another_agent_runs_on_that_agents_connected_provider() {
        let t = Targets { routing: None, mission_kind: AgentKind::ClaudeCode, provider_id: "claude".into(), connected: vec![(AgentKind::ClaudeCode, "claude".into()), (AgentKind::AgentCli, "agy".into())] };
        assert_eq!(t.provider_for(AgentKind::ClaudeCode).as_deref(), Some("claude"));
        assert_eq!(t.provider_for(AgentKind::AgentCli).as_deref(), Some("agy"));
        let none = Targets { connected: vec![(AgentKind::ClaudeCode, "claude".into())], ..t.clone() };
        assert_eq!(none.provider_for(AgentKind::AgentCli), None);
    }
}
