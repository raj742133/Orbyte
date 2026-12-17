//! Cross-crate glue the agent engine needs from the rest of the app (orbyte_agents::AgentHooks).
use orbyte_agents::{AgentHooks, ContextInjection};
use orbyte_context::context::draft::{AutoDraftGate, DRAFT_PROMPT};
use orbyte_context::context::handlers::service as memory;
use orbyte_context::ws::Workspace;
use orbyte_core::{CancellationToken, ModelRequest, Services};
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::{Arc, Weak};

/// Native yes/no dialog through the app's Shell. Anything but an explicit yes is a no.
async fn confirm(s: Weak<Services>, message: String, detail: String, yes: &'static str) -> bool {
    let Some(s) = s.upgrade() else { return false };
    tokio::task::spawn_blocking(move || {
        let arg = json!({ "type": "question", "message": message, "detail": detail, "buttons": [yes, "Cancel"], "defaultId": 1, "cancelId": 1 });
        matches!(s.shell().window("confirm", arg), Ok(Value::Bool(true)))
    })
    .await
    .unwrap_or(false)
}

/// Runs blocking project-memory work off the async threads. None when the app is gone or the task panicked.
async fn blocking<T: Send + 'static>(w: &Weak<Services>, f: impl FnOnce(Arc<Services>) -> T + Send + 'static) -> Option<T> {
    let s = w.upgrade()?;
    tokio::task::spawn_blocking(move || f(s)).await.ok()
}

/// Automatic STATE.md draft after a completed run that changed files (TS index.ts autoDraft): only when the setting is
/// on and memory is on, gated and spaced per folder; the result is only a pending proposal the user reviews.
async fn auto_draft(w: Weak<Services>, root: PathBuf, provider: String, prompt: String) {
    static GATE: once_cell::sync::Lazy<Mutex<AutoDraftGate>> = once_cell::sync::Lazy::new(|| Mutex::new(AutoDraftGate::new(None, None)));
    let Some(s) = w.upgrade() else { return };
    if s.setting("autoDraft").as_bool() == Some(false) {
        return;
    }
    let key = root.to_string_lossy().to_string();
    let ok = blocking(&w, {
        let (root, key) = (root.clone(), key.clone());
        move |s| {
            let (Ok(svc), Ok(ws)) = (memory(&s), Workspace::open(&root)) else { return false };
            if svc.status(&ws).map(|st| st.mode != "on").unwrap_or(true) {
                return false;
            }
            GATE.lock().enter(&key, &prompt, svc.pending_state_proposal(&ws))
        }
    })
    .await
    .unwrap_or(false);
    if !ok {
        return;
    }
    let req = ModelRequest { provider: Some(provider), prompt: DRAFT_PROMPT.into(), cwd: Some(root.clone()), isolated: false, model: None };
    match s.models().complete(req, CancellationToken::new()).await {
        Ok(reply) => {
            let _ = blocking(&w, move |s| {
                if let (Ok(svc), Ok(ws)) = (memory(&s), Workspace::open(&root)) {
                    if let Err(e) = svc.draft_from_reply(&ws, &reply) {
                        orbyte_core::redact::log("warn", &format!("[orbyte] automatic memory draft skipped: {}", e.message));
                    }
                }
            })
            .await;
        }
        Err(e) => orbyte_core::redact::log("warn", &format!("[orbyte] automatic memory draft skipped: {}", e.message)),
    }
    GATE.lock().done(&key);
}

/// Mission steps run through the agent task runner in their worktree (TS `runnerFor(ws)`): each step is a recorded task
/// with the route's model and effort and the mission's pinned memory; a retry after an Antigravity failure is marked
/// with a `route.fallback` record.
fn install_mission_steps(services: &Arc<Services>) {
    use orbyte_context::mission::service::{set_mission_deps, MissionDeps, StepRequest, StepRun};
    let w = Arc::downgrade(services);
    let w2 = w.clone();
    let step = Arc::new(move |req: StepRequest, cancel: CancellationToken| {
        let w = w.clone();
        Box::pin(async move {
            let s = w.upgrade().ok_or_else(|| orbyte_core::AppError::internal("app is closing"))?;
            let runner = orbyte_agents::worktree_runner(&s, &req.project_id, req.cwd);
            let pinned_context = req.pinned.map(|(text, parts, mission_id)| orbyte_agents::PinnedContext {
                text,
                parts: parts.into_iter().map(|n| json!({ "name": n })).collect(),
                dropped: json!([]),
                flags: vec![],
                mission_id,
            });
            let input = orbyte_agents::StartInput { provider_id: req.provider_id, prompt: req.prompt, model: req.model, effort: req.effort, pinned_context, ..Default::default() };
            let task = runner.start(input).await?;
            let id = task.id.clone();
            let done = {
                let (runner, id, s) = (runner.clone(), id.clone(), s.clone());
                Box::pin(async move {
                    tokio::select! {
                        _ = runner.settled(&id) => {}
                        _ = cancel.cancelled() => {
                            runner.cancel(&id);
                            runner.settled(&id).await;
                        }
                    }
                    orbyte_agents::task_status(&s, &id).unwrap_or_else(|| "failed".into())
                }) as futures::future::BoxFuture<'static, String>
            };
            Ok(StepRun { task_id: id, done })
        }) as futures::future::BoxFuture<'static, orbyte_core::AppResult<StepRun>>
    });
    let record_fallback = Arc::new(move |task: &str, info: Value| {
        if let Some(s) = w2.upgrade() {
            let err: String = info.get("error").and_then(Value::as_str).unwrap_or("").chars().take(120).collect();
            orbyte_agents::record_event(&s, task, "route.fallback", &format!("Retried on Claude Code after Antigravity failed ({err})"), info);
        }
    });
    // A step's checks: Proof Mode's npm-script runner, one instance per step so parallel steps do not block each other
    // (each runs in its own worktree, so they do not share build output).
    let checks = Arc::new(|dir: std::path::PathBuf, ids: Vec<String>| {
        Box::pin(async move {
            let proof = orbyte_agents::proof::Proof::default();
            match proof.run(&dir, &ids).await {
                Ok(r) => r.checks.into_iter().map(|c| orbyte_context::mission::service::CheckOutcome { id: c.id, state: c.state, evidence: c.evidence }).collect(),
                Err(e) => ids.into_iter().map(|id| orbyte_context::mission::service::CheckOutcome { id, state: "unverified".into(), evidence: e.message.clone() }).collect(),
            }
        }) as futures::future::BoxFuture<'static, Vec<orbyte_context::mission::service::CheckOutcome>>
    });
    set_mission_deps(services, MissionDeps { step: Some(step), record_fallback: Some(record_fallback), checks: Some(checks), ..Default::default() });
}

pub fn install(services: &Arc<Services>) {
    install_mission_steps(services);
    let w = Arc::downgrade(services);
    let (w1, w2, w3, w4, w5, w6, w7, w8, w9, w10) = (w.clone(), w.clone(), w.clone(), w.clone(), w.clone(), w.clone(), w.clone(), w.clone(), w.clone(), w);
    let hooks = AgentHooks {
        confirm_workspace: Some(Arc::new(move |root: PathBuf| {
            let w = w1.clone();
            Box::pin(async move {
                let detail = format!("{}\n\nThe agent can read files here and, in Act mode, propose edits for your approval.", root.display());
                confirm(w, "Run an agent in this folder?".into(), detail, "Run agent").await
            })
        })),
        confirm_agy_tools: Some(Arc::new(move || {
            let w = w2.clone();
            Box::pin(async move {
                confirm(w, "Add Orbyte's test tools to Antigravity?".into(), "Antigravity will be able to call Orbyte's preview and testing tools for this project.".into(), "Add tools").await
            })
        })),
        mcp_config: Some(Arc::new(move |project: String| {
            let w = w3.clone();
            Box::pin(async move {
                let s = w.upgrade()?;
                orbyte_web::preview_mcp_config(&s, &project).await.ok()
            })
        })),
        skill_context: Some(Arc::new(move |root: PathBuf, prompt: String| {
            let w = w4.clone();
            Box::pin(async move { blocking(&w, move |s| orbyte_context::skills::context_for_root(&s, Some(&root), &prompt)).await.unwrap_or_default() })
        })),
        // Approved project memory for a run (empty when memory is off; `blocked` refuses the run).
        context: Some(Arc::new(move |root: PathBuf, budget: usize, handoff: Option<(String, String)>| {
            let w = w5.clone();
            Box::pin(async move {
                let inj = blocking(&w, move |s| {
                    let svc = memory(&s)?;
                    let ws = Workspace::open(&root)?;
                    Ok::<_, orbyte_core::AppError>(svc.build_injection(&ws, Some(budget), handoff))
                })
                .await
                .ok_or_else(|| orbyte_core::AppError::internal("project memory task failed"))??;
                Ok(ContextInjection {
                    text: inj.text,
                    parts: inj.parts.iter().map(|p| serde_json::to_value(p).unwrap_or(Value::Null)).collect(),
                    dropped: json!(inj.dropped),
                    flags: inj.flags,
                    blocked: inj.blocked,
                    handoff_from: inj.handoff_from,
                })
            })
        })),
        write_handoff: Some(Arc::new(move |root: PathBuf, text: String| {
            let w = w6.clone();
            Box::pin(async move {
                let _ = blocking(&w, move |s| {
                    if let (Ok(svc), Ok(ws)) = (memory(&s), Workspace::open(&root)) {
                        let _ = svc.handoff_write(&ws, &text);
                    }
                })
                .await;
            })
        })),
        // First run in a folder without project memory: create PROJECT.md and STATE.md from Orbyte's templates.
        ensure_memory: Some(Arc::new(move |root: PathBuf| {
            let w = w7.clone();
            Box::pin(async move {
                let _ = blocking(&w, move |s| {
                    let (Ok(svc), Ok(ws)) = (memory(&s), Workspace::open(&root)) else { return };
                    if svc.status(&ws).map(|st| st.mode != "none").unwrap_or(true) {
                        return;
                    }
                    if let Ok((_, proposals)) = svc.init(&ws, true, false) {
                        for p in proposals {
                            let _ = svc.decide(&ws, &p.id, true, None);
                        }
                    }
                })
                .await;
            })
        })),
        observe: Some(Arc::new(move |root: PathBuf, facts: Vec<String>, task: String| {
            let w = w8.clone();
            Box::pin(async move {
                blocking(&w, move |s| match (memory(&s), Workspace::open(&root)) {
                    (Ok(svc), Ok(ws)) => svc.observe(&ws, &facts, Some(&task)),
                    _ => false,
                })
                .await
                .unwrap_or(false)
            })
        })),
        auto_draft: Some(Arc::new(move |root: PathBuf, provider: String, _task: String, prompt: String| {
            tokio::spawn(auto_draft(w9.clone(), root, provider, prompt));
        })),
        // A run ended while the window is in the background: flash the taskbar button and notify (fixed text only).
        notify_task_end: Some(Arc::new(move |_task: String, status: String| {
            if status != "completed" && status != "failed" {
                return;
            }
            if let Some(s) = w10.upgrade() {
                let body = if status == "completed" { "An agent run finished." } else { "An agent run failed." };
                let _ = s.shell().window("attention", json!({ "flash": true, "notify": body }));
            }
        })),
    };
    orbyte_agents::set_hooks(services, hooks);
}

#[cfg(test)]
mod tests {
    use super::*;
    use orbyte_core::RecordingEmitter;

    /// The real hooks against a real orbyte.sqlite and project folder: first run sets up memory, the next run gets it.
    #[tokio::test(flavor = "multi_thread")]
    async fn memory_hooks_set_up_and_inject_project_memory() {
        let ud = tempfile::tempdir().unwrap();
        let proj = tempfile::tempdir().unwrap();
        std::fs::write(proj.path().join("README.md"), "# Demo\n\nA small demo project.\n").unwrap();
        let h = orbyte_app_services::open(ud.path());
        let services = Services::new(Arc::new(RecordingEmitter::default()), h.settings.clone(), h.secrets.clone(), ud.path().into(), ud.path().into());
        install(&services);
        let hooks = orbyte_agents::agent::hooks::get(&services);
        let root = dunce::canonicalize(proj.path()).unwrap();

        let empty = (hooks.context.as_ref().unwrap())(root.clone(), 8000, None).await.unwrap();
        assert!(empty.text.is_empty(), "no memory before setup");

        (hooks.ensure_memory.as_ref().unwrap())(root.clone()).await;

        let inj = (hooks.context.as_ref().unwrap())(root.clone(), 8000, None).await.unwrap();
        assert!(!inj.text.is_empty(), "memory is injected after setup");
        let names: Vec<String> = inj.parts.iter().filter_map(|p| p.get("name").and_then(Value::as_str).map(str::to_string)).collect();
        assert!(names.iter().any(|n| n.contains("PROJECT")), "{names:?}");
        assert!(inj.blocked.is_none());

        assert!((hooks.observe.as_ref().unwrap())(root.clone(), vec!["files changed: a.txt".into()], "t1".into()).await);
        (hooks.write_handoff.as_ref().unwrap())(root.clone(), "Previous chat ended.".into()).await;
        let (lines, names) = (hooks.skill_context.as_ref().unwrap())(root.clone(), "make a diagram".into()).await;
        assert!(lines.is_empty() && names.is_empty(), "no skills installed");
        h.close();
    }
}
