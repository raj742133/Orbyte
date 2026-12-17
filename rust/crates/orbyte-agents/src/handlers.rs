//! IPC wiring: providers:*, tasks:*, approvals:*, proof:*, testing:* (providers/handlers.ts, agent/handlers.ts,
//! agent/tasks.ts taskRunHandlers, proof.ts, index.ts), plus the per-project task runners and the ModelRunner.
use crate::agent::files::{purge_attachments, workspace_key, AttachmentInput, TaskActiveFile, ATTACHMENT_TTL_MS};
use crate::agent::history::{fork_slice, turns_of};
use crate::agent::hints::open_file_for_agent;
use crate::agent::hooks;
use crate::agent::recorder::{Append, Recorder};
use crate::agent::runtime::{ApprovalBroker, Decision, NextInput};
use crate::agent::tasks::{Limiter, RunnerDeps, StartInput, Summarize, SummarizeJob, TaskAutoRoute, TaskRunner};
use crate::agent::test_tools::{clean_test_artifacts, find_browser, list_test_shots, test_artifact_dir, test_mcp_servers, TestToolPaths, TEST_ARTIFACT_MAX_BYTES, TEST_ARTIFACT_TTL_MS};
use crate::claude_sessions::{list_claude_sessions, search_claude_sessions, snippet};
use crate::db::Db;
use crate::patch::checkpoints::CheckpointStore;
use crate::proof::{Proof, ProofHistory};
use crate::providers::clients::{model_client_for, ClientDeps};
use crate::providers::registry::ProviderRegistry;
use crate::providers::router::route_task;
use crate::providers::schema::{Provider, ProviderInput, ProviderKind, RouteRequest};
use crate::providers::turn::{McpConfig, OnOpenFile, OnPointAt, TestTools};
use crate::util::{now_ms, take};
use crate::validate::{is_uuid, len_between, model_slug, uuid_field};
use crate::ws::Workspace;
use orbyte_core::{AppError, AppResult, CancellationToken, Ctx, Empty, ErrorCode, ModelRequest, ModelRunner, Perm, Router, Services};
use parking_lot::Mutex;
use regex::Regex;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

// ---- shared state ---------------------------------------------------------------------------------------------------

pub fn recorder(s: &Arc<Services>) -> Arc<Recorder> {
    let db = Db::of(s);
    s.singleton("agents:recorder", move || Recorder::new(db))
}
pub fn broker(s: &Services) -> Arc<ApprovalBroker> {
    s.singleton("agents:broker", ApprovalBroker::default)
}
fn limiter(s: &Services) -> Arc<Limiter> {
    s.singleton("agents:limiter", || Limiter::new(3))
}
fn checkpoints(s: &Arc<Services>) -> Arc<CheckpointStore> {
    let db = Db::of(s);
    s.singleton("agents:checkpoints", move || CheckpointStore::new(Some(db)))
}
fn registry_has_secret(s: &Services) -> impl Fn(&str) -> bool + '_ {
    move |id: &str| s.secrets.get(id).ok().flatten().is_some()
}
fn attachments_dir(s: &Services) -> PathBuf {
    s.user_data.join("attachments")
}
fn test_root(s: &Services) -> PathBuf {
    s.user_data.join("test-artifacts")
}
fn get_provider(s: &Arc<Services>, id: &str) -> AppResult<Provider> {
    let db = Db::of(s);
    let has = registry_has_secret(s);
    ProviderRegistry { db: &db, has_secret: &has }.get(id)
}
fn reveal(s: &Arc<Services>) -> impl Fn(&str) -> AppResult<Option<String>> + '_ {
    move |id: &str| s.secrets.get(id)
}

/// Playwright + Chrome DevTools MCP servers for one project's run (index.ts testTools), or None.
fn test_tools_for(s: &Arc<Services>, project_id: &str, task_id: Option<&str>) -> Option<serde_json::Map<String, Value>> {
    let node = orbyte_core::process::which("node")?;
    let env = |k: &str| std::env::var(k).ok();
    let exists = |p: &std::path::Path| p.exists();
    let paths = TestToolPaths { node, modules: s.resources.join("node_modules"), out_dir: test_artifact_dir(&test_root(s), project_id, task_id), browser: find_browser(&env, &exists) };
    test_mcp_servers(&paths, &exists)
}

fn setting_bool(s: &Services, key: &str, default: bool) -> bool {
    s.setting(key).as_bool().unwrap_or(default)
}

/// Tests only: where agent CLIs are found instead of PATH (a scripted fake). Set from code, never from the environment.
pub fn set_cli_resolve(s: &Services, r: Option<crate::providers::turn::Resolve>) {
    *s.singleton("agents:cli-resolve", || parking_lot::RwLock::new(None::<crate::providers::turn::Resolve>)).write() = r;
}

/// The production client builder for one project (index.ts clientFor).
fn client_for(s: &Arc<Services>, project_id: &str) -> crate::agent::tasks::ClientFor {
    let s = s.clone();
    let pid = project_id.to_string();
    Arc::new(move |p: &Provider, mut c: ClientDeps| {
        c.lean = setting_bool(&s, "leanChat", true);
        if c.resolve.is_none() {
            c.resolve = s.singleton("agents:cli-resolve", || parking_lot::RwLock::new(None::<crate::providers::turn::Resolve>)).read().clone();
        }
        let h = hooks::get(&s);
        if let Some(f) = h.mcp_config {
            let pid = pid.clone();
            let m: McpConfig = Arc::new(move || f(pid.clone()));
            c.mcp_config = Some(m);
        }
        let (s2, pid2) = (s.clone(), pid.clone());
        let tt: TestTools = Arc::new(move |task: Option<&str>| test_tools_for(&s2, &pid2, task));
        c.test_tools = Some(tt);
        // Antigravity markers act only for runs in the project's own folder.
        let (s3, pid3, cwd3) = (s.clone(), pid.clone(), c.cwd.clone());
        let open: OnOpenFile = Arc::new(move |r| {
            if s3.root(&pid3).as_ref() != Some(&cwd3) {
                return;
            }
            if let Ok(ws) = Workspace::open(&cwd3) {
                if let (_, _, Some(ev)) = open_file_for_agent(&ws, &pid3, &r, None) {
                    s3.emit("editor:highlight", ev);
                }
            }
        });
        c.on_open_file = Some(open);
        let (s4, pid4, cwd4) = (s.clone(), pid.clone(), c.cwd.clone());
        let point: OnPointAt = Arc::new(move |a| {
            if s4.root(&pid4).as_ref() != Some(&cwd4) {
                return;
            }
            let mut ev = json!({ "projectId": pid4, "target": a.target, "at": now_ms() });
            if let Some(l) = a.label {
                ev["label"] = json!(l);
            }
            s4.emit("ui:point", ev);
        });
        c.on_point_at = Some(point);
        model_client_for(p, c, &reveal(&s))
    })
}

fn summarize_for(s: &Arc<Services>) -> Summarize {
    let s = s.clone();
    Arc::new(move |p: Provider, job: SummarizeJob| {
        let s = s.clone();
        Box::pin(async move {
            let client = model_client_for(&p, ClientDeps { cwd: job.cwd.clone(), isolated: true, lean: true, model: job.model.clone(), ..Default::default() }, &reveal(&s))?;
            let turn = client.next(NextInput { task_id: None, prompt: job.prompt, history: job.history }, &job.cancel).await?;
            if job.cancel.is_cancelled() {
                return Err(AppError::new(ErrorCode::ProviderFailed, "Compaction was cancelled"));
            }
            match turn.get("message").and_then(Value::as_str) {
                Some(m) if !m.trim().is_empty() => Ok(m.to_string()),
                _ => Err(AppError::new(ErrorCode::ProviderFailed, "The summary came back empty")),
            }
        })
    })
}

static BOARD: once_cell::sync::Lazy<Regex> = once_cell::sync::Lazy::new(|| Regex::new(r"(?i)^drawings/[^/]+\.excalidraw$").unwrap());

/// The project's task runner (one run at a time per project; three at a time across the app).
pub fn runner(s: &Arc<Services>, project_id: &str) -> Arc<TaskRunner> {
    let map = s.singleton("agents:runners", || Mutex::new(HashMap::<String, Arc<TaskRunner>>::new()));
    let mut m = map.lock();
    if let Some(r) = m.get(project_id) {
        return r.clone();
    }
    let s2 = s.clone();
    let pid1 = project_id.to_string();
    let r = build_runner(s, project_id, Arc::new(move || s2.root(&pid1)), hooks::get(s));
    m.insert(project_id.to_string(), r.clone());
    r
}

/// A runner for one mission step in a git worktree (TS `runnerFor(ws)`): same recorder, providers, approvals and
/// app-wide limit as the project's runner, but its folder is the worktree and there is no folder-confirm dialog (the
/// mission start already asked).
pub fn worktree_runner(s: &Arc<Services>, project_id: &str, root: PathBuf) -> Arc<TaskRunner> {
    let mut h = hooks::get(s);
    h.confirm_workspace = None;
    // Project memory lives in the project folder: the mission pins it at start. Hooks that would set up or write
    // `.orbyte/` memory must not run in a step's worktree (those files would count as the step's changes).
    h.ensure_memory = None;
    h.write_handoff = None;
    h.observe = None;
    h.auto_draft = None;
    build_runner(s, project_id, Arc::new(move || Some(root.clone())), h)
}

/// The run's status as recorded ("completed", "failed", "cancelled", ...).
pub fn task_status(s: &Arc<Services>, task_id: &str) -> Option<String> {
    recorder(s).get_task(task_id).ok().map(|t| t.status)
}

/// Adds an event to a run's record (e.g. `route.fallback`).
pub fn record_event(s: &Arc<Services>, task_id: &str, kind: &str, summary: &str, payload: Value) {
    let _ = recorder(s).append(task_id, Append::new(kind, summary).payload(payload));
}

fn build_runner(s: &Arc<Services>, project_id: &str, workspace: Arc<dyn Fn() -> Option<PathBuf> + Send + Sync>, h: hooks::AgentHooks) -> Arc<TaskRunner> {
    let (s1, s3, s4, s5, s6) = (s.clone(), s.clone(), s.clone(), s.clone(), s.clone());
    let pid2 = project_id.to_string();
    let notify = h.notify_task_end.clone();
    let deps = RunnerDeps {
        recorder: recorder(s),
        broker: broker(s),
        provider: Arc::new(move |id: &str| get_provider(&s1, id)),
        workspace,
        client_for: client_for(s, project_id),
        compaction: Some(Arc::new(move || (setting_bool(&s3, "autoCompact", true), s3.setting("compactAt").as_u64().unwrap_or(75)))),
        summarize: Some(summarize_for(s)),
        attachments_dir: Some(attachments_dir(s)),
        on_progress: Some(Arc::new(move |e| s4.emit("tasks:progress", e))),
        on_usage: Some(Arc::new(move |u| s5.emit("tasks:usage", serde_json::to_value(u).unwrap_or(Value::Null)))),
        on_task_end: Some(Arc::new(move |task: &str, status: &str| {
            s6.emit("projects:changed", json!({ "at": now_ms() }));
            if let Some(f) = &notify {
                f(task.to_string(), status.to_string());
            }
        })),
        on_patches_applied: {
            let s7 = s.clone();
            Some(Arc::new(move |root: &std::path::Path, paths: &[String]| {
                if s7.root(&pid2).as_deref() != Some(root) {
                    return; // a mission worktree, not the project's own files
                }
                for p in paths {
                    let kind = if p == crate::todo::TODO_PATH { "todos" } else if BOARD.is_match(p) { "board" } else { continue };
                    s7.emit("agent:changed", json!({ "projectId": pid2, "kind": kind, "path": p, "at": now_ms() }));
                }
            }))
        },
        hooks: h,
        checkpoints: checkpoints(s),
        limiter: Some(limiter(s)),
        max_steps: None,
        autonomy: None,
    };
    TaskRunner::new(deps)
}

/// Cancels every run of every project and waits for them (app quit).
pub async fn cancel_all(s: &Arc<Services>) {
    let map = s.singleton("agents:runners", || Mutex::new(HashMap::<String, Arc<TaskRunner>>::new()));
    let runners: Vec<Arc<TaskRunner>> = map.lock().values().cloned().collect();
    for r in runners {
        r.cancel_all().await;
    }
    proofs(s).lock().values().for_each(|p| p.shutdown());
}

fn proofs(s: &Services) -> Arc<Mutex<HashMap<String, Arc<Proof>>>> {
    s.singleton("agents:proofs", || Mutex::new(HashMap::new()))
}

// ---- request shapes -------------------------------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct IdReq {
    id: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct SetEnabledReq {
    id: String,
    enabled: bool,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct TaskIdReq {
    task_id: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct CheckReq {
    task_id: String,
    patch_id: String,
    checks: Vec<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ImportReq {
    /// A file made by "Export chat" (tasks:export) on this or another PC.
    data: Value,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct UndoReq {
    task_id: String,
    /// Revert only what was applied at or after this event (a user message): "undo from here".
    #[serde(default)]
    since_event_id: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct QueryReq {
    query: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ForkReq {
    task_id: String,
    #[serde(default)]
    up_to_event_id: Option<String>,
    #[serde(default)]
    side: Option<bool>,
    #[serde(default)]
    quote: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RenameReq {
    task_id: String,
    title: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RunReq {
    #[serde(default)]
    auto_route: Option<TaskAutoRoute>,
    #[serde(default)]
    attachments: Option<Vec<AttachmentInput>>,
    provider_id: String,
    prompt: String,
    #[serde(default)]
    task_id: Option<String>,
    #[serde(default)]
    autonomous: Option<bool>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    effort: Option<String>,
    #[serde(default)]
    active_file: Option<TaskActiveFile>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct CompactReq {
    task_id: String,
    provider_id: String,
    #[serde(default)]
    model: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct DecideReq {
    task_id: String,
    patch_id: String,
    decision: String,
    #[serde(default)]
    keep: Option<Vec<i64>>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct PreviewReq {
    task_id: String,
    patch_id: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ProofRunReq {
    checks: Vec<String>,
}
#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct LimitReq {
    #[serde(default)]
    limit: Option<f64>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct AgySetReq {
    enabled: bool,
}

const EFFORTS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];
static PATTERN: once_cell::sync::Lazy<Regex> = once_cell::sync::Lazy::new(|| Regex::new(r"^[A-Za-z0-9_@.\-/*?]+$").unwrap());

fn search_query(q: &str) -> AppResult<String> {
    let q = q.trim().to_string();
    len_between("query", &q, 2, 200)?;
    Ok(q)
}

fn int_limit(v: Option<f64>, max: f64) -> AppResult<Option<usize>> {
    match v {
        None => Ok(None),
        Some(n) if n.fract() == 0.0 && (1.0..=max).contains(&n) => Ok(Some(n as usize)),
        Some(_) => Err(AppError::validation(format!("Invalid request at limit: expected an integer from 1 to {max}"))),
    }
}

impl RunReq {
    fn validate(self) -> AppResult<StartInput> {
        uuid_field("providerId", &self.provider_id)?;
        let prompt = self.prompt.trim().to_string();
        len_between("prompt", &prompt, 1, 8000)?;
        if let Some(t) = &self.task_id {
            len_between("taskId", t, 1, 100)?;
        }
        if let Some(m) = &self.model {
            model_slug("model", m)?;
        }
        if let Some(e) = &self.effort {
            if !EFFORTS.contains(&e.as_str()) {
                return Err(AppError::validation("Invalid request at effort: Invalid option"));
            }
        }
        if let Some(ar) = &self.auto_route {
            uuid_field("autoRoute.frontendProviderId", &ar.frontend_provider_id)?;
            if let Some(m) = &ar.model {
                model_slug("autoRoute.model", m)?;
            }
            if let Some(e) = &ar.effort {
                if !EFFORTS.contains(&e.as_str()) {
                    return Err(AppError::validation("Invalid request at autoRoute.effort: Invalid option"));
                }
            }
            if let Some(p) = &ar.patterns {
                if p.is_empty() || p.len() > 20 || p.iter().any(|x| x.is_empty() || x.chars().count() > 120 || !PATTERN.is_match(x)) {
                    return Err(AppError::validation("Invalid request at autoRoute.patterns: 1-20 glob patterns"));
                }
            }
        }
        let attachments = self.attachments.unwrap_or_default();
        if attachments.len() > 12 {
            return Err(AppError::validation("Invalid request at attachments: Too big: expected array to have <=12 items"));
        }
        for a in &attachments {
            a.validate()?;
        }
        if let Some(af) = &self.active_file {
            af.validate()?;
        }
        Ok(StartInput { provider_id: self.provider_id, prompt, task_id: self.task_id, model: self.model, effort: self.effort, autonomous: self.autonomous.unwrap_or(false), pinned_context: None, attachments, auto_route: self.auto_route, active_file: self.active_file })
    }
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct UsageHistoryReq {
    days: u32,
    #[serde(default)]
    all: bool,
}

fn mine(ctx: &Ctx) -> AppResult<Vec<crate::agent::recorder::TaskRun>> {
    let Some(root) = ctx.services.root(&ctx.project_id) else { return Ok(vec![]) };
    let key = workspace_key(&root);
    Ok(recorder(&ctx.services).list_tasks(100)?.into_iter().filter(|t| t.workspace_id == key).collect())
}

fn claude_home() -> Option<PathBuf> {
    orbyte_core::process::home_dir().map(|h| h.join(".claude"))
}

pub fn register(r: &mut Router) {
    // providers:*
    r.add("providers:list", Perm::Read, |ctx: Ctx, _: Empty| async move {
        let db = Db::of(&ctx.services);
        let has = registry_has_secret(&ctx.services);
        Ok(ProviderRegistry { db: &db, has_secret: &has }.list())
    });
    r.add("providers:add", Perm::Write, |ctx: Ctx, req: ProviderInput| async move {
        let db = Db::of(&ctx.services);
        let has = registry_has_secret(&ctx.services);
        ProviderRegistry { db: &db, has_secret: &has }.add(req.validate()?)
    });
    r.add("providers:remove", Perm::Write, |ctx: Ctx, req: IdReq| async move {
        uuid_field("id", &req.id)?;
        let db = Db::of(&ctx.services);
        let has = registry_has_secret(&ctx.services);
        ProviderRegistry { db: &db, has_secret: &has }.remove(&req.id)
    });
    r.add("providers:setEnabled", Perm::Write, |ctx: Ctx, req: SetEnabledReq| async move {
        uuid_field("id", &req.id)?;
        let db = Db::of(&ctx.services);
        let has = registry_has_secret(&ctx.services);
        ProviderRegistry { db: &db, has_secret: &has }.set_enabled(&req.id, req.enabled)
    });
    r.add("providers:route", Perm::Read, |ctx: Ctx, req: RouteRequest| async move {
        req.validate()?;
        let db = Db::of(&ctx.services);
        let has = registry_has_secret(&ctx.services);
        Ok(route_task(&req, &ProviderRegistry { db: &db, has_secret: &has }.list()))
    });

    // tasks:* (list/search/fork/external are scoped to the project's folder)
    r.add("tasks:list", Perm::Read, |ctx: Ctx, _: Empty| async move { mine(&ctx) });
    // Runs, tokens and time per day from the Flight Recorder (this project, or every project with all: true).
    r.add("usage:history", Perm::Read, |ctx: Ctx, q: UsageHistoryReq| async move {
        if !(1..=90).contains(&q.days) {
            return Err(AppError::validation("Invalid request at days"));
        }
        let now = now_ms();
        let rows = recorder(&ctx.services).run_rows(now - i64::from(q.days) * 86_400_000)?;
        let only = if q.all { None } else { Some(ctx.services.root(&ctx.project_id).map(|r| workspace_key(&r)).unwrap_or_default()) };
        Ok(crate::usage_history::summarize(&rows, only.as_deref(), q.days, now))
    });
    r.add("tasks:external", Perm::Read, |ctx: Ctx, _: Empty| async move {
        Ok(match (ctx.services.root(&ctx.project_id), claude_home()) {
            (Some(root), Some(home)) => tokio::task::spawn_blocking(move || list_claude_sessions(&home, &root.to_string_lossy())).await.unwrap_or_default(),
            _ => vec![],
        })
    });
    r.add("tasks:searchExternal", Perm::Read, |ctx: Ctx, req: QueryReq| async move {
        let q = search_query(&req.query)?;
        Ok(match (ctx.services.root(&ctx.project_id), claude_home()) {
            (Some(root), Some(home)) => tokio::task::spawn_blocking(move || search_claude_sessions(&home, &root.to_string_lossy(), &q)).await.unwrap_or_default(),
            _ => vec![],
        })
    });
    r.add("tasks:search", Perm::Read, |ctx: Ctx, req: QueryReq| async move {
        let q = search_query(&req.query)?.to_lowercase();
        let rec = recorder(&ctx.services);
        let mut out = vec![];
        for t in mine(&ctx)? {
            if let Some(text) = turns_of(&rec.events(&t.id)?).into_iter().find(|x| x.to_lowercase().contains(&q)) {
                out.push(json!({ "taskId": t.id, "snippet": snippet(&text, &q) }));
            }
            if out.len() >= 30 {
                break;
            }
        }
        Ok(out)
    });
    r.add("tasks:fork", Perm::Write, |ctx: Ctx, req: ForkReq| async move {
        uuid_field("taskId", &req.task_id)?;
        if let Some(u) = &req.up_to_event_id {
            len_between("upToEventId", u, 1, 100)?;
        }
        if req.quote.as_ref().map(|q| q.chars().count() > 4000).unwrap_or(false) {
            return Err(AppError::validation("Invalid request at quote: Too big: expected string to have <=4000 characters"));
        }
        let rec = recorder(&ctx.services);
        let src = mine(&ctx)?.into_iter().find(|t| t.id == req.task_id).ok_or_else(|| AppError::not_found("That chat is not in this folder."))?;
        let events = rec.events(&req.task_id)?;
        let slice = fork_slice(&events, req.up_to_event_id.as_deref()).map_err(|_| AppError::not_found("That message is not in this chat."))?;
        let side = req.side.unwrap_or(false);
        let fork = rec.create_task(&src.workspace_id, Some(&src.mode), slice.prompt.as_deref())?;
        for e in &slice.copy {
            let payload = serde_json::from_str::<Value>(&e.redacted_payload_json).ok().filter(Value::is_object).unwrap_or(json!({}));
            rec.append(&fork.id, Append::new(&e.kind, e.summary.clone()).payload(payload))?;
        }
        let summary = if side {
            "Side chat opened".to_string()
        } else if req.up_to_event_id.is_some() && !slice.at_latest {
            format!("Forked at message {}", slice.messages)
        } else {
            "Forked".into()
        };
        rec.append(
            &fork.id,
            Append::new("fork.created", summary).payload(json!({ "fromTaskId": req.task_id, "upToEventId": req.up_to_event_id, "messages": slice.messages, "nativeSession": if side { None } else { slice.native_session.clone() }, "side": side })),
        )?;
        if side {
            rec.append(&fork.id, Append::new("chat.side", "Side chat").payload(json!({ "parentTaskId": req.task_id, "quote": take(req.quote.as_deref().unwrap_or(""), 4000) })))?;
        }
        rec.rename_task(&fork.id, &take(&format!("{}{}", if side { "Side chat: " } else { "Fork of " }, src.title.clone().unwrap_or_else(|| "chat".into())), 120))?;
        rec.set_status(&fork.id, "completed", None)
    });
    r.add("tasks:import", Perm::Write, |ctx: Ctx, req: ImportReq| async move {
        let root = ctx.services.root(&ctx.project_id).ok_or_else(|| AppError::validation("Open a folder before importing a chat"))?;
        let plan = crate::chat_import::plan(&req.data)?;
        let rec = recorder(&ctx.services);
        let t = rec.create_task(&workspace_key(&root), Some("approval-first"), plan.prompt.as_deref())?;
        for (kind, summary, payload) in plan.events {
            rec.append(&t.id, Append::new(&kind, summary).payload(payload))?;
        }
        rec.append(&t.id, Append::new("chat.imported", "Imported from another PC").payload(json!({ "fromTaskId": plan.from_id, "events": plan.count })))?;
        rec.rename_task(&t.id, &take(&plan.title, 120))?;
        rec.set_status(&t.id, "completed", None)
    });
    r.add("tasks:events", Perm::Read, |ctx: Ctx, req: TaskIdReq| async move {
        uuid_field("taskId", &req.task_id)?;
        recorder(&ctx.services).events(&req.task_id)
    });
    r.add("tasks:export", Perm::Read, |ctx: Ctx, req: TaskIdReq| async move {
        uuid_field("taskId", &req.task_id)?;
        recorder(&ctx.services).export(&req.task_id)
    });
    r.add("tasks:delete", Perm::Write, |ctx: Ctx, req: TaskIdReq| async move {
        uuid_field("taskId", &req.task_id)?;
        Ok(json!({ "deleted": recorder(&ctx.services).delete_task(&req.task_id)? }))
    });
    r.add("tasks:rename", Perm::Write, |ctx: Ctx, req: RenameReq| async move {
        len_between("taskId", &req.task_id, 1, 200)?;
        let title = req.title.trim().to_string();
        len_between("title", &title, 1, 120)?;
        recorder(&ctx.services).rename_task(&req.task_id, &title)
    });
    r.add("tasks:run", Perm::Write, |ctx: Ctx, req: RunReq| async move {
        let input = req.validate()?;
        runner(&ctx.services, &ctx.project_id).start(input).await
    });
    r.add("tasks:cancel", Perm::Read, |ctx: Ctx, req: TaskIdReq| async move {
        uuid_field("taskId", &req.task_id)?;
        Ok(json!({ "cancelled": runner(&ctx.services, &ctx.project_id).cancel(&req.task_id) }))
    });
    r.add("tasks:undo", Perm::Write, |ctx: Ctx, req: UndoReq| async move {
        uuid_field("taskId", &req.task_id)?;
        let since = match &req.since_event_id {
            None => None,
            Some(id) => {
                uuid_field("sinceEventId", id)?;
                let ev = recorder(&ctx.services).events(&req.task_id)?.into_iter().find(|e| &e.id == id);
                Some(ev.ok_or_else(|| AppError::new(ErrorCode::NotFound, "That step is not in this chat"))?.timestamp)
            }
        };
        let (undone, skipped) = runner(&ctx.services, &ctx.project_id).undo_since(&req.task_id, since).await?;
        Ok(json!({ "undone": undone, "skipped": skipped }))
    });
    r.add("tasks:compact", Perm::Write, |ctx: Ctx, req: CompactReq| async move {
        uuid_field("taskId", &req.task_id)?;
        uuid_field("providerId", &req.provider_id)?;
        if let Some(m) = &req.model {
            model_slug("model", m)?;
        }
        let (compacted, messages) = runner(&ctx.services, &ctx.project_id).compact(&req.task_id, &req.provider_id, req.model).await?;
        Ok(json!({ "compacted": compacted, "messages": messages }))
    });

    // approvals:*
    r.add("approvals:pending", Perm::Read, |ctx: Ctx, _: Empty| async move {
        let rec = recorder(&ctx.services);
        let mut out = vec![];
        for (task, patch) in broker(&ctx.services).pending() {
            if let Some(p) = rec.patches(&task)?.into_iter().find(|p| p.id == patch) {
                out.push(json!({ "taskId": task, "patch": p }));
            }
        }
        Ok(out)
    });
    r.add("approvals:decide", Perm::Write, |ctx: Ctx, req: DecideReq| async move {
        uuid_field("taskId", &req.task_id)?;
        uuid_field("patchId", &req.patch_id)?;
        if let Some(k) = &req.keep {
            if k.is_empty() || k.len() > 10_000 || k.iter().any(|n| !(0..=10_000).contains(n)) {
                return Err(AppError::validation("Invalid request at keep: 1-10000 block indexes from 0 to 10000"));
            }
        }
        let d = match (req.decision.as_str(), req.keep) {
            ("approve", Some(mut k)) => {
                let mut seen = std::collections::HashSet::new();
                k.retain(|x| seen.insert(*x));
                Decision::Keep(k)
            }
            ("approve", None) => Decision::Approve,
            ("reject", _) => Decision::Reject,
            _ => return Err(AppError::validation("Invalid request at decision: Invalid option")),
        };
        broker(&ctx.services).decide(&req.task_id, &req.patch_id, d)?;
        Ok(Value::Null)
    });
    r.add("approvals:preview", Perm::Read, |ctx: Ctx, req: PreviewReq| async move {
        uuid_field("taskId", &req.task_id)?;
        uuid_field("patchId", &req.patch_id)?;
        broker(&ctx.services).preview(&req.task_id, &req.patch_id)
    });

    // "Check before approving": the project's checks on a scratch copy with the waiting change applied.
    r.add("approvals:check", Perm::Write, |ctx: Ctx, req: CheckReq| async move {
        uuid_field("taskId", &req.task_id)?;
        uuid_field("patchId", &req.patch_id)?;
        if req.checks.is_empty() || req.checks.len() > 4 || req.checks.iter().any(|c| !crate::proof::CHECK_IDS.contains(&c.as_str())) {
            return Err(AppError::validation("Invalid request at checks: 1-4 of lint, typecheck, test, build"));
        }
        let root = ctx.services.root(&ctx.project_id).ok_or_else(|| AppError::new(ErrorCode::NoWorkspace, "Open a folder before running checks"))?;
        let pv = broker(&ctx.services).preview(&req.task_id, &req.patch_id)?;
        let p = proofs(&ctx.services).lock().entry(ctx.project_id.clone()).or_insert_with(|| Arc::new(Proof::default())).clone();
        if p.active() {
            return Err(AppError::busy("Checks are already running."));
        }
        let (path, proposed) = (pv.path.clone(), pv.proposed);
        let scratch = tokio::task::spawn_blocking(move || crate::scratch::make(&root, &path, &proposed)).await.map_err(AppError::internal)??;
        let result = p.run(&scratch.dir, &req.checks).await;
        let _ = tokio::task::spawn_blocking(move || drop(scratch)).await;
        let mut result = result?;
        result.dirty = Some(true); // the scratch copy is never a clean commit
        let _ = recorder(&ctx.services).append(
            &req.task_id,
            Append::new("patch.checked", format!("Checks with the change to {} applied: {}", pv.path, result.verdict)).payload(json!({ "patchId": req.patch_id, "path": pv.path, "verdict": result.verdict, "counts": result.counts })),
        );
        Ok(result)
    });

    // proof:*
    r.add("proof:run", Perm::Write, |ctx: Ctx, req: ProofRunReq| async move {
        if req.checks.is_empty() || req.checks.len() > 4 || req.checks.iter().any(|c| !crate::proof::CHECK_IDS.contains(&c.as_str())) {
            return Err(AppError::validation("Invalid request at checks: 1-4 of lint, typecheck, test, build"));
        }
        let root = ctx.services.root(&ctx.project_id).ok_or_else(|| AppError::new(ErrorCode::NoWorkspace, "Open a folder before running checks"))?;
        let p = proofs(&ctx.services).lock().entry(ctx.project_id.clone()).or_insert_with(|| Arc::new(Proof::default())).clone();
        let result = p.run(&root, &req.checks).await?;
        ProofHistory { db: Some(Db::of(&ctx.services)) }.record(&ctx.project_id, &result);
        Ok(result)
    });
    r.add("proof:history", Perm::Read, |ctx: Ctx, req: Option<LimitReq>| async move {
        let limit = int_limit(req.unwrap_or_default().limit, 50.0)?;
        Ok(ProofHistory { db: Some(Db::of(&ctx.services)) }.list(&ctx.project_id, limit))
    });
    r.add("proof:shots", Perm::Read, |ctx: Ctx, req: Option<LimitReq>| async move {
        let limit = int_limit(req.unwrap_or_default().limit, 24.0)?.unwrap_or(12);
        let root = test_root(&ctx.services);
        let pid = ctx.project_id.clone();
        Ok(tokio::task::spawn_blocking(move || list_test_shots(&root, &pid, limit)).await.unwrap_or_default())
    });

    // testing:*
    r.add("testing:agyStatus", Perm::Read, |_ctx: Ctx, _: Empty| async move { Ok(crate::agy_test_tools::status(None).await) });
    r.add("testing:agySet", Perm::Write, |ctx: Ctx, req: AgySetReq| async move {
        let servers = if req.enabled { test_tools_for(&ctx.services, "_antigravity", None) } else { None };
        let confirm = hooks::get(&ctx.services).confirm_agy_tools;
        crate::agy_test_tools::set(None, req.enabled, servers, async move {
            match confirm {
                Some(f) => f().await,
                None => false, // no dialog available: a lasting change to agy's config is never made unasked
            }
        })
        .await
    });
}

/// Startup work: interrupted runs are closed, old attachments and test artifacts are removed (best-effort).
pub fn init(s: &Arc<Services>) {
    if !s.safe_mode() {
        let _ = recorder(s).recover();
    }
    let (a, t) = (attachments_dir(s), test_root(s));
    std::thread::spawn(move || {
        purge_attachments(&a, ATTACHMENT_TTL_MS, now_ms());
        clean_test_artifacts(&t, None, now_ms(), TEST_ARTIFACT_TTL_MS, TEST_ARTIFACT_MAX_BYTES);
    });
}

// ---- ModelRunner -----------------------------------------------------------------------------------------------------

struct Runner(Arc<Services>);

fn pick_provider(s: &Arc<Services>, want: Option<&str>) -> AppResult<Provider> {
    let db = Db::of(s);
    let has = registry_has_secret(s);
    let list: Vec<Provider> = ProviderRegistry { db: &db, has_secret: &has }.list().into_iter().filter(|p| p.enabled).collect();
    let by_kind = |k: ProviderKind| list.iter().find(|p| p.kind == k).cloned();
    let found = match want {
        Some(id) if is_uuid(id) => list.iter().find(|p| p.id == id).cloned(),
        Some("claude-code") => by_kind(ProviderKind::ClaudeCode),
        Some("antigravity") | Some("agent-cli") => by_kind(ProviderKind::AgentCli),
        Some(_) => None,
        None => by_kind(ProviderKind::ClaudeCode).or_else(|| by_kind(ProviderKind::AgentCli)),
    };
    found.ok_or_else(|| AppError::new(ErrorCode::ProviderFailed, "No enabled Claude Code or Antigravity provider is set up. Add one in Settings > Providers."))
}

#[async_trait::async_trait]
impl ModelRunner for Runner {
    /// One model turn. `isolated`: no tools and no saved session (commit drafts, completions). Otherwise the CLI runs in
    /// `cwd` in its configured mode (propose: read tools only; act: edits approved through the preview MCP hook).
    async fn complete(&self, req: ModelRequest, cancel: CancellationToken) -> AppResult<String> {
        let s = &self.0;
        let p = pick_provider(s, req.provider.as_deref())?;
        let cwd = req.cwd.clone().unwrap_or_else(std::env::temp_dir);
        let mut deps = ClientDeps { cwd, isolated: req.isolated, lean: req.isolated || setting_bool(s, "leanChat", true), model: req.model.clone(), ..Default::default() };
        if !req.isolated {
            if let Some(f) = hooks::get(s).mcp_config {
                let m: McpConfig = Arc::new(move || f("_runner".into()));
                deps.mcp_config = Some(m);
            }
        }
        let client = model_client_for(&p, deps, &reveal(s))?;
        let turn = client.next(NextInput { task_id: None, prompt: req.prompt, history: vec![] }, &cancel).await?;
        if cancel.is_cancelled() {
            return Err(AppError::new(ErrorCode::ProviderFailed, "Cancelled"));
        }
        match turn.get("type").and_then(Value::as_str) {
            Some("patch") => Ok(serde_json::to_string(&turn).unwrap_or_default()),
            _ => Ok(turn.get("message").and_then(Value::as_str).unwrap_or("").to_string()),
        }
    }
}

/// The app's `ModelRunner` (install with `services.set_models(model_runner(&services))`).
pub fn model_runner(services: &Arc<Services>) -> Arc<dyn ModelRunner> {
    Arc::new(Runner(services.clone()))
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn call(r: &Router, s: &Arc<Services>, ch: &str, p: Value) -> Value {
        r.dispatch(s, ch, true, p).await
    }

    #[tokio::test]
    async fn channels_dispatch_end_to_end() {
        let s = Services::for_tests();
        crate::db::create_test_db(&s.user_data);
        let mut r = Router::new();
        register(&mut r);
        for ch in [
            "providers:list", "providers:add", "providers:remove", "providers:setEnabled", "providers:route", "tasks:list", "tasks:search", "tasks:fork", "tasks:external", "tasks:searchExternal", "tasks:events",
            "tasks:export", "tasks:import", "tasks:delete", "tasks:rename", "tasks:run", "tasks:cancel", "tasks:undo", "tasks:compact", "proof:run", "proof:history", "proof:shots", "testing:agyStatus", "testing:agySet",
            "approvals:pending", "approvals:decide", "approvals:preview", "approvals:check",
        ] {
            assert!(r.has(ch), "{ch}");
        }
        let target = json!({ "command": "claude", "loginTermsAcknowledged": true }).to_string();
        let added = call(&r, &s, "providers:add", json!({ "label": "Claude", "kind": "claude-code", "target": target })).await;
        assert_eq!(added["ok"], true, "{added}");
        let pid = added["data"]["id"].as_str().unwrap().to_string();
        assert_eq!(call(&r, &s, "providers:list", json!({})).await["data"].as_array().unwrap().len(), 1);
        assert_eq!(call(&r, &s, "providers:setEnabled", json!({ "id": pid, "enabled": false })).await["data"]["enabled"], false);
        assert_eq!(call(&r, &s, "providers:remove", json!({ "id": "nope" })).await["code"], "VALIDATION");

        // No folder open: no chats, and a run is refused.
        assert_eq!(call(&r, &s, "tasks:list", json!({ "projectId": "p1" })).await["data"], json!([]));
        let run = call(&r, &s, "tasks:run", json!({ "projectId": "p1", "providerId": pid, "prompt": "hi" })).await;
        assert_eq!(run["code"], "NO_WORKSPACE", "{run}");
        assert_eq!(call(&r, &s, "tasks:run", json!({ "providerId": pid, "prompt": "  ", "extra": 1 })).await["code"], "VALIDATION");
        assert_eq!(call(&r, &s, "tasks:run", json!({ "providerId": pid, "prompt": "x", "effort": "huge" })).await["code"], "VALIDATION");

        // A chat in the project's folder is listed, searchable, renamable, forkable and exportable.
        let ws = tempfile::tempdir().unwrap();
        s.set_root("p1", Some(ws.path().to_path_buf()));
        let rec = recorder(&s);
        let t = rec.create_task(&workspace_key(ws.path()), None, Some("Explain the parser")).unwrap();
        rec.append(&t.id, Append::new("model.response", "r").payload(json!({ "type": "final", "message": "The parser reads tokens" }))).unwrap();
        rec.set_status(&t.id, "completed", None).unwrap();
        assert_eq!(call(&r, &s, "tasks:list", json!({ "projectId": "p1" })).await["data"].as_array().unwrap().len(), 1);
        let hit = call(&r, &s, "tasks:search", json!({ "projectId": "p1", "query": "TOKENS" })).await;
        assert_eq!(hit["data"][0]["snippet"], "The parser reads tokens");
        assert_eq!(call(&r, &s, "tasks:search", json!({ "projectId": "p1", "query": "x" })).await["code"], "VALIDATION");
        assert_eq!(call(&r, &s, "tasks:rename", json!({ "taskId": t.id, "title": "  Parser  " })).await["data"]["title"], "Parser");
        let fork = call(&r, &s, "tasks:fork", json!({ "projectId": "p1", "taskId": t.id, "side": true, "quote": "reads" })).await;
        assert_eq!(fork["data"]["title"], "Side chat: Parser", "{fork}");
        let fid = fork["data"]["id"].as_str().unwrap().to_string();
        let evs = call(&r, &s, "tasks:events", json!({ "taskId": fid })).await;
        let kinds: Vec<&str> = evs["data"].as_array().unwrap().iter().map(|e| e["type"].as_str().unwrap()).collect();
        assert!(kinds.contains(&"model.response") && kinds.contains(&"fork.created") && kinds.contains(&"chat.side"), "{kinds:?}");
        assert_eq!(call(&r, &s, "tasks:export", json!({ "taskId": t.id })).await["data"]["task"]["id"], t.id);
        let ex = call(&r, &s, "tasks:export", json!({ "taskId": t.id })).await["data"].clone();
        let im = call(&r, &s, "tasks:import", json!({ "projectId": "p1", "data": ex })).await;
        assert_eq!(im["data"]["status"], "completed", "{im}");
        assert!(im["data"]["title"].as_str().unwrap().ends_with("(imported)"));
        assert_eq!(call(&r, &s, "tasks:import", json!({ "projectId": "p1", "data": { "schemaVersion": 1 } })).await["code"], "VALIDATION");
        assert_eq!(call(&r, &s, "tasks:delete", json!({ "taskId": fid })).await["data"], json!({ "deleted": true }));
        assert_eq!(call(&r, &s, "tasks:cancel", json!({ "projectId": "p1", "taskId": t.id })).await["data"], json!({ "cancelled": false }));
        assert_eq!(call(&r, &s, "tasks:undo", json!({ "projectId": "p1", "taskId": t.id })).await["data"], json!({ "undone": 0, "skipped": 0 }));

        // Approvals: nothing waiting; deciding an unknown patch is NOT_FOUND.
        assert_eq!(call(&r, &s, "approvals:pending", json!({})).await["data"], json!([]));
        let u = "00000000-0000-4000-8000-000000000001";
        assert_eq!(call(&r, &s, "approvals:decide", json!({ "taskId": u, "patchId": u, "decision": "approve" })).await["code"], "NOT_FOUND");
        assert_eq!(call(&r, &s, "approvals:decide", json!({ "taskId": u, "patchId": u, "decision": "maybe" })).await["code"], "VALIDATION");
        assert_eq!(call(&r, &s, "approvals:check", json!({ "projectId": "p1", "taskId": u, "patchId": u, "checks": ["test"] })).await["code"], "NOT_FOUND");
        assert_eq!(call(&r, &s, "approvals:check", json!({ "projectId": "p1", "taskId": u, "patchId": u, "checks": ["deploy"] })).await["code"], "VALIDATION");

        // Proof history and shots accept an absent request.
        assert_eq!(call(&r, &s, "proof:history", Value::Null).await["data"], json!([]));
        assert_eq!(call(&r, &s, "proof:history", json!({ "limit": 51 })).await["code"], "VALIDATION");
        assert_eq!(call(&r, &s, "proof:shots", json!({ "projectId": "p1" })).await["data"], json!([]));
        assert_eq!(call(&r, &s, "proof:run", json!({ "projectId": "p1", "checks": ["deploy"] })).await["code"], "VALIDATION");

        // Safe mode: writes are refused by the router.
        s.set_safe_mode(true);
        assert_eq!(call(&r, &s, "providers:add", json!({ "label": "x", "kind": "claude-code", "target": target })).await["code"], "SAFE_MODE");
    }
}
