//! Mission Control (`missions:*`): a reviewed plan of steps, each run by an agent in its own git worktree, merged
//! into the checkout only after review.
pub mod dag;
pub mod draft;
pub mod plan;
pub mod route;
pub mod runner;
pub mod service;
pub mod worktree;

use crate::validation;
use dag::{check_parsed, PlanCheck};
use orbyte_core::{AppResult, Ctx, Empty, Perm, Router};
use plan::{parse_plan, valid_agent, NodeAgent, ID};
use serde::Deserialize;
use serde_json::{json, Value};
use service::service;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CheckReq {
    plan: Value,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct StartReq {
    provider_id: String,
    plan: Value,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct IdReq {
    mission_id: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct NodeReq {
    mission_id: String,
    node_id: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RouteReq {
    plan: Value,
    #[serde(default)]
    provider_id: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct DraftReq {
    provider_id: String,
    goal: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct AgentReq {
    mission_id: String,
    node_id: String,
    agent: Option<NodeAgent>,
}

fn id_ok(s: &str, what: &str) -> AppResult<()> {
    if ID.is_match(s) {
        Ok(())
    } else {
        Err(validation(format!("Invalid request at {what}")))
    }
}
fn uuid_ok(s: &str) -> AppResult<()> {
    if crate::context::is_uuid(s) {
        Ok(())
    } else {
        Err(validation("Invalid request at providerId"))
    }
}
/// The contract validates the plan's shape (`MissionPlan`) before the handler runs.
fn shape_ok(plan: &Value) -> AppResult<()> {
    parse_plan(plan).map(|_| ()).map_err(|e| validation(format!("Invalid request at plan: {}", e.join("; "))))
}

pub fn register(r: &mut Router) {
    r.add("missions:check", Perm::Read, |_ctx: Ctx, req: CheckReq| async move {
        let p = parse_plan(&req.plan).map_err(|e| validation(format!("Invalid request at plan: {}", e.join("; "))))?;
        Ok(match check_parsed(p) {
            PlanCheck::Ok { order, layers, .. } => json!({ "ok": true, "order": order, "layers": layers }),
            PlanCheck::Err(errors) => json!({ "ok": false, "errors": errors }),
        })
    });
    r.add("missions:start", Perm::Write, |ctx: Ctx, req: StartReq| async move {
        uuid_ok(&req.provider_id)?;
        shape_ok(&req.plan)?;
        service(&ctx).start(&ctx, &req.provider_id, &req.plan).await
    });
    r.add("missions:status", Perm::Read, |ctx: Ctx, req: IdReq| async move {
        id_ok(&req.mission_id, "missionId")?;
        service(&ctx).status(&req.mission_id)
    });
    r.add("missions:cancel", Perm::Read, |ctx: Ctx, req: IdReq| async move {
        id_ok(&req.mission_id, "missionId")?;
        Ok(service(&ctx).cancel(&req.mission_id))
    });
    r.add("missions:list", Perm::Read, |ctx: Ctx, _: Empty| async move { Ok(service(&ctx).list(&ctx).await) });
    r.add("missions:review", Perm::Read, |ctx: Ctx, req: NodeReq| async move {
        id_ok(&req.mission_id, "missionId")?;
        id_ok(&req.node_id, "nodeId")?;
        service(&ctx).review(&ctx, &req.mission_id, &req.node_id).await
    });
    r.add("missions:apply", Perm::Write, |ctx: Ctx, req: NodeReq| async move {
        id_ok(&req.mission_id, "missionId")?;
        id_ok(&req.node_id, "nodeId")?;
        service(&ctx).apply(&ctx, &req.mission_id, &req.node_id).await
    });
    r.add("missions:discard", Perm::Write, |ctx: Ctx, req: IdReq| async move {
        id_ok(&req.mission_id, "missionId")?;
        service(&ctx).discard(&ctx, &req.mission_id).await
    });
    r.add("missions:route", Perm::Read, |ctx: Ctx, req: RouteReq| async move {
        if let Some(p) = &req.provider_id {
            uuid_ok(p)?;
        }
        shape_ok(&req.plan)?;
        service(&ctx).route(&ctx.services, &req.plan, req.provider_id.as_deref())
    });
    r.add("missions:draftPlan", Perm::Write, |ctx: Ctx, req: DraftReq| async move {
        uuid_ok(&req.provider_id)?;
        let goal = req.goal.trim();
        if goal.chars().count() < 3 || goal.chars().count() > 4000 {
            return Err(validation("Invalid request at goal"));
        }
        let root = ctx.root()?;
        draft::draft(&ctx.services, &req.provider_id, &root, goal).await
    });
    r.add("missions:setNodeAgent", Perm::Write, |ctx: Ctx, req: AgentReq| async move {
        id_ok(&req.mission_id, "missionId")?;
        id_ok(&req.node_id, "nodeId")?;
        if req.agent.as_ref().is_some_and(|a| !valid_agent(a)) {
            return Err(validation("Invalid request at agent"));
        }
        service(&ctx).set_node_agent(&req.mission_id, &req.node_id, req.agent.map(|a| (a.kind, a.model, a.effort)))
    });
}

#[cfg(test)]
mod tests {
    use super::runner::tests::FakeTrees;
    use super::service::{set_mission_deps, MissionDeps};
    use super::worktree::WorktreeManager;
    use crate::testutil::*;
    use orbyte_core::{AppError, ErrorCode, Services};
    use serde_json::{json, Value};
    use std::sync::Arc;
    use std::time::Duration;

    const CLAUDE: &str = "00000000-0000-4000-8000-0000000000c1";
    const AGY: &str = "00000000-0000-4000-8000-0000000000a1";

    async fn wait_done(r: &orbyte_core::Router, s: &Arc<Services>, id: &str) -> Value {
        for _ in 0..200 {
            let v = r.dispatch(s, "missions:status", true, json!({ "missionId": id })).await;
            if v["data"]["running"] == false {
                return v["data"].clone();
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("mission did not finish");
    }

    fn setup(trees: Arc<FakeTrees>) -> (orbyte_core::Router, Arc<Services>, tempfile::TempDir) {
        let s = Services::for_tests();
        let d = tempdir();
        s.set_root("default", Some(canon(d.path())));
        let t2 = trees.clone();
        set_mission_deps(&s, MissionDeps { worktrees: Some(Arc::new(move |_, _| t2.clone() as Arc<dyn WorktreeManager>)), max_concurrency: None, ..Default::default() });
        add_provider(&s, CLAUDE, "Claude", "claude-code");
        add_provider(&s, AGY, "Antigravity", "agent-cli");
        s.set_shell(YesShell::new(true));
        (router(), s, d)
    }

    fn plan() -> Value {
        json!({ "title": "Ship it", "context": false, "nodes": [{ "id": "a", "title": "a", "prompt": "write a", "ownedPaths": ["src"] }] })
    }

    #[tokio::test]
    async fn check_route_and_refusals() {
        let (r, s, _d) = setup(Arc::new(FakeTrees::default()));
        let v = r.dispatch(&s, "missions:check", true, json!({ "plan": plan() })).await;
        assert_eq!(v["data"], json!({ "ok": true, "order": ["a"], "layers": [["a"]] }));
        let bad = json!({ "title": "t", "nodes": [{ "id": "a", "title": "a", "prompt": "p", "dependsOn": ["a"] }] });
        assert_eq!(r.dispatch(&s, "missions:check", true, json!({ "plan": bad })).await["data"]["ok"], false);
        assert_eq!(r.dispatch(&s, "missions:check", true, json!({ "plan": { "title": "t" } })).await["code"], "VALIDATION");
        let routed = json!({ "title": "t", "nodes": [{ "id": "a", "title": "a", "prompt": "restyle", "ownedPaths": ["src/renderer/a.tsx"] }], "routing": { "mode": "by-area", "frontend": { "providerId": AGY } } });
        let v = r.dispatch(&s, "missions:route", true, json!({ "plan": routed })).await;
        assert_eq!(v["data"]["nodes"]["a"]["kind"], "agent-cli", "{v}");
        assert_eq!(r.dispatch(&s, "missions:status", true, json!({ "missionId": "nope" })).await["code"], "NOT_FOUND");
        assert_eq!(r.dispatch(&s, "missions:start", true, json!({ "providerId": "x", "plan": plan() })).await["code"], "VALIDATION");

        s.set_shell(YesShell::new(false));
        let v = r.dispatch(&s, "missions:start", true, json!({ "providerId": CLAUDE, "plan": plan() })).await;
        assert_eq!(v["message"], "Mission not started: you did not confirm.");
        s.set_shell(YesShell::new(true));
        // Routing names Antigravity for the frontend but the provider is Claude Code.
        let wrong = json!({ "title": "t", "nodes": [{ "id": "a", "title": "a", "prompt": "restyle", "ownedPaths": ["src/renderer/a.tsx"] }], "routing": { "mode": "by-area", "frontend": { "providerId": CLAUDE } } });
        let v = r.dispatch(&s, "missions:start", true, json!({ "providerId": CLAUDE, "plan": wrong })).await;
        assert!(v["message"].as_str().unwrap().contains("but that provider is claude-code"), "{v}");
        s.set_root("default", None);
        assert_eq!(r.dispatch(&s, "missions:start", true, json!({ "providerId": CLAUDE, "plan": plan() })).await["code"], "NO_WORKSPACE");
    }

    /// With the app's step runner installed, each step is one agent task in its worktree, with the route's model and
    /// effort; status shows the running task id.
    #[tokio::test]
    async fn steps_run_through_the_installed_task_runner() {
        use super::service::{StepRequest, StepRun};
        let trees = Arc::new(FakeTrees::default());
        let (r, s, _d) = setup(trees.clone());
        let seen: Arc<parking_lot::Mutex<Vec<(String, String, Option<String>, Option<String>, String)>>> = Default::default();
        let (seen2, t2) = (seen.clone(), trees.clone());
        let gate = Arc::new(tokio::sync::Notify::new());
        let gate2 = gate.clone();
        let step = Arc::new(move |req: StepRequest, _c: orbyte_core::CancellationToken| {
            let cwd = req.cwd.display().to_string();
            t2.edits.lock().insert(cwd.clone(), vec!["src/a.ts".into()]);
            seen2.lock().push((req.provider_id, req.project_id, req.model, req.effort, cwd));
            let gate = gate2.clone();
            Box::pin(async move {
                let done = Box::pin(async move {
                    gate.notified().await;
                    "completed".to_string()
                }) as futures::future::BoxFuture<'static, String>;
                Ok(StepRun { task_id: "task-1".into(), done })
            }) as futures::future::BoxFuture<'static, orbyte_core::AppResult<StepRun>>
        });
        let t3 = trees.clone();
        set_mission_deps(&s, MissionDeps { worktrees: Some(Arc::new(move |_, _| t3.clone() as Arc<dyn WorktreeManager>)), step: Some(step), ..Default::default() });
        let p = json!({ "title": "t", "context": false, "nodes": [{ "id": "a", "title": "a", "prompt": "write a", "ownedPaths": ["src"], "agent": { "kind": "claude-code", "model": "opus", "effort": "high", "locked": true } }] });
        let v = r.dispatch(&s, "missions:start", true, json!({ "providerId": CLAUDE, "plan": p })).await;
        let id = v["data"]["missionId"].as_str().unwrap().to_string();
        let mut task = Value::Null;
        for _ in 0..200 {
            task = r.dispatch(&s, "missions:status", true, json!({ "missionId": id })).await["data"]["nodes"]["a"]["taskId"].clone();
            if !task.is_null() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(task, "task-1");
        gate.notify_one();
        let st = wait_done(&r, &s, &id).await;
        assert_eq!(st["nodes"]["a"]["state"], "done", "{st}");
        assert!(st["nodes"]["a"].get("taskId").is_none());
        let (pid, project, model, effort, cwd) = seen.lock()[0].clone();
        assert_eq!((pid.as_str(), project.as_str()), (CLAUDE, "default"));
        assert_eq!((model.as_deref(), effort.as_deref()), (Some("opus"), Some("high")));
        assert!(cwd.contains(&id), "runs in the step's worktree: {cwd}");
    }

    /// A fake step runner: records each prompt and marks the tree changed. Returns the prompts seen.
    fn recording_steps(trees: &Arc<FakeTrees>) -> (super::service::StepRunner, Arc<parking_lot::Mutex<Vec<(String, String)>>>) {
        use super::service::{StepRequest, StepRun};
        let prompts: Arc<parking_lot::Mutex<Vec<(String, String)>>> = Default::default();
        let (p2, t2) = (prompts.clone(), trees.clone());
        let step: super::service::StepRunner = Arc::new(move |req: StepRequest, _c: orbyte_core::CancellationToken| {
            let cwd = req.cwd.display().to_string();
            t2.edits.lock().insert(cwd, vec!["src/a.ts".into()]);
            p2.lock().push((req.provider_id, req.prompt));
            Box::pin(async move { Ok(StepRun { task_id: "t".into(), done: Box::pin(async { "completed".to_string() }) }) }) as futures::future::BoxFuture<'static, orbyte_core::AppResult<StepRun>>
        });
        (step, prompts)
    }
    /// Check results in order: each call takes the next list (the last one repeats). Records the folders checked.
    fn scripted_checks(script: Vec<Vec<(&'static str, &'static str)>>) -> (super::service::CheckRunner, Arc<parking_lot::Mutex<Vec<String>>>) {
        use super::service::CheckOutcome;
        let calls: Arc<parking_lot::Mutex<Vec<String>>> = Default::default();
        let c2 = calls.clone();
        let runner: super::service::CheckRunner = Arc::new(move |dir: std::path::PathBuf, _ids: Vec<String>| {
            let n = { let mut c = c2.lock(); c.push(dir.display().to_string()); c.len() - 1 };
            let out: Vec<CheckOutcome> = script[n.min(script.len() - 1)].iter().map(|(id, st)| CheckOutcome { id: (*id).into(), state: (*st).into(), evidence: format!("{id} said {st}: expected 2, got 3") }).collect();
            Box::pin(async move { out }) as futures::future::BoxFuture<'static, Vec<CheckOutcome>>
        });
        (runner, calls)
    }
    fn verified_plan(extra: Value) -> Value {
        let mut p = json!({ "title": "t", "context": false, "nodes": [{ "id": "a", "title": "Add discount", "prompt": "write a", "ownedPaths": ["src"], "agent": { "kind": "claude-code", "locked": true } }] });
        for (k, v) in extra.as_object().unwrap() {
            p[k] = v.clone();
        }
        p
    }

    #[tokio::test]
    async fn failing_checks_go_back_to_the_agent_until_they_pass() {
        let trees = Arc::new(FakeTrees::default());
        let (r, s, _d) = setup(trees.clone());
        let (step, prompts) = recording_steps(&trees);
        let (checks, calls) = scripted_checks(vec![vec![("typecheck", "passed"), ("test", "failed")], vec![("typecheck", "passed"), ("test", "passed")]]);
        let shell = YesShell::new(true);
        s.set_shell(shell.clone());
        let t3 = trees.clone();
        set_mission_deps(&s, MissionDeps { worktrees: Some(Arc::new(move |_, _| t3.clone() as Arc<dyn WorktreeManager>)), step: Some(step), checks: Some(checks), ..Default::default() });
        let v = r.dispatch(&s, "missions:start", true, json!({ "providerId": CLAUDE, "plan": verified_plan(json!({ "checks": ["typecheck", "test"] })) })).await;
        let id = v["data"]["missionId"].as_str().unwrap().to_string();
        let st = wait_done(&r, &s, &id).await;
        let a = &st["nodes"]["a"];
        assert_eq!(a["state"], "done", "{st}");
        assert_eq!(a["verify"], json!({ "checks": [{ "id": "typecheck", "state": "passed" }, { "id": "test", "state": "passed" }], "verdict": "passed", "fixes": 1 }), "{st}");
        let p = prompts.lock().clone();
        assert_eq!(p.len(), 2);
        assert!(p[1].1.contains("npm run test (failed)") && p[1].1.contains("expected 2, got 3") && !p[1].1.contains("typecheck (failed)"), "{}", p[1].1);
        assert!(p[1].1.contains("Do not delete, skip or weaken tests"));
        assert_eq!(calls.lock().len(), 2);
        assert!(calls.lock()[0].contains(&id), "checks run in the step's worktree");
        // The confirm told the user what would happen after each step.
        let asked = format!("{:?}", shell.asked.lock());
        assert!(asked.contains("npm run typecheck, test") && asked.contains("up to 2 time(s)"), "{asked}");
    }

    #[tokio::test]
    async fn checks_still_failing_after_the_fixes_keep_the_work_and_say_so() {
        let trees = Arc::new(FakeTrees::default());
        let (r, s, _d) = setup(trees.clone());
        let (step, prompts) = recording_steps(&trees);
        let (checks, calls) = scripted_checks(vec![vec![("test", "failed")]]);
        let t3 = trees.clone();
        set_mission_deps(&s, MissionDeps { worktrees: Some(Arc::new(move |_, _| t3.clone() as Arc<dyn WorktreeManager>)), step: Some(step), checks: Some(checks), ..Default::default() });
        let v = r.dispatch(&s, "missions:start", true, json!({ "providerId": CLAUDE, "plan": verified_plan(json!({ "checks": ["test"], "fixAttempts": 1 })) })).await;
        let id = v["data"]["missionId"].as_str().unwrap().to_string();
        let st = wait_done(&r, &s, &id).await;
        let a = &st["nodes"]["a"];
        assert_eq!(a["state"], "done", "kept for review: {st}");
        assert_eq!((a["verify"]["verdict"].clone(), a["verify"]["fixes"].clone()), (json!("failed"), json!(1)));
        assert!(a["branch"].is_string());
        assert_eq!((prompts.lock().len(), calls.lock().len()), (2, 2));
    }

    #[tokio::test]
    async fn the_other_agent_reviews_and_its_issues_are_fixed_once() {
        let trees = Arc::new(FakeTrees::default());
        let (r, s, _d) = setup(trees.clone());
        let (step, prompts) = recording_steps(&trees);
        let (checks, calls) = scripted_checks(vec![vec![("test", "passed")]]);
        let models = FakeModels::new(|req| {
            assert!(req.isolated, "the reviewer gets no tools");
            assert!(req.prompt.contains("+changed src/a.ts") && req.prompt.contains("Add discount"), "{}", req.prompt);
            Ok("VERDICT: CHANGES\n- src/a.ts: the discount is applied twice".into())
        });
        s.set_models(models.clone());
        let t3 = trees.clone();
        set_mission_deps(&s, MissionDeps { worktrees: Some(Arc::new(move |_, _| t3.clone() as Arc<dyn WorktreeManager>)), step: Some(step), checks: Some(checks), ..Default::default() });
        let v = r.dispatch(&s, "missions:start", true, json!({ "providerId": CLAUDE, "plan": verified_plan(json!({ "checks": ["test"], "review": true })) })).await;
        let id = v["data"]["missionId"].as_str().unwrap().to_string();
        let st = wait_done(&r, &s, &id).await;
        let a = &st["nodes"]["a"];
        assert_eq!(a["state"], "done", "{st}");
        assert_eq!(a["verify"]["review"], json!({ "by": "agent-cli", "verdict": "changes", "notes": "- src/a.ts: the discount is applied twice" }), "{st}");
        assert_eq!(a["verify"]["fixes"], 1);
        let calls_models = models.calls.lock().clone();
        assert_eq!(calls_models.len(), 1, "reviewed once");
        assert_eq!(calls_models[0].provider.as_deref(), Some(AGY), "the OTHER agent reviews a Claude Code step");
        let p = prompts.lock().clone();
        assert_eq!(p.len(), 2);
        assert!(p[1].1.contains("applied twice") && p[1].1.contains("If a point is wrong"), "{}", p[1].1);
        assert_eq!(calls.lock().len(), 2, "checks run again after the review fix");
    }

    #[tokio::test]
    async fn review_is_skipped_without_the_other_agent_and_nothing_runs_without_settings() {
        let trees = Arc::new(FakeTrees::default());
        let (r, s, _d) = setup(trees.clone());
        crate::testutil::remove_provider(&s, AGY);
        let (step, prompts) = recording_steps(&trees);
        let (checks, calls) = scripted_checks(vec![vec![("test", "passed")]]);
        let t3 = trees.clone();
        set_mission_deps(&s, MissionDeps { worktrees: Some(Arc::new(move |_, _| t3.clone() as Arc<dyn WorktreeManager>)), step: Some(step), checks: Some(checks), ..Default::default() });
        let v = r.dispatch(&s, "missions:start", true, json!({ "providerId": CLAUDE, "plan": verified_plan(json!({ "review": true })) })).await;
        let id = v["data"]["missionId"].as_str().unwrap().to_string();
        let st = wait_done(&r, &s, &id).await;
        assert_eq!(st["nodes"]["a"]["verify"]["review"]["verdict"], "skipped", "{st}");
        assert!(st["nodes"]["a"]["verify"]["review"]["notes"].as_str().unwrap().contains("Antigravity is not connected"));
        // No checks and no review: nothing after the step.
        let v = r.dispatch(&s, "missions:start", true, json!({ "providerId": CLAUDE, "plan": verified_plan(json!({})) })).await;
        let id = v["data"]["missionId"].as_str().unwrap().to_string();
        let st = wait_done(&r, &s, &id).await;
        assert!(st["nodes"]["a"].get("verify").is_none(), "{st}");
        assert_eq!((prompts.lock().len(), calls.lock().len()), (2, 0));
    }

    #[test]
    fn independent_steps_with_owned_paths_run_side_by_side() {
        use super::plan::parse_plan;
        use super::service::mission_workers;
        let two = |c: u32, owned: bool| {
            let o = if owned { json!(["src/a"]) } else { json!([]) };
            let o2 = if owned { json!(["src/b"]) } else { json!([]) };
            parse_plan(&json!({ "title": "t", "concurrency": c, "nodes": [{ "id": "a", "title": "a", "prompt": "p", "ownedPaths": o }, { "id": "b", "title": "b", "prompt": "p", "ownedPaths": o2 }] })).unwrap()
        };
        assert_eq!(mission_workers(&two(3, true)), 3);
        assert_eq!(mission_workers(&two(2, true)), 2);
        assert_eq!(mission_workers(&two(3, false)), 1, "steps without owned paths may collide: one at a time");
        let bad = parse_plan(&json!({ "title": "t", "checks": ["test", "deploy"], "fixAttempts": 4, "nodes": [{ "id": "a", "title": "a", "prompt": "p" }] })).unwrap_err();
        assert!(bad.iter().any(|e| e.starts_with("checks:")) && bad.iter().any(|e| e.starts_with("fixAttempts:")), "{bad:?}");
    }

    #[test]
    fn review_verdicts_are_parsed_strictly() {
        use super::service::parse_review;
        assert_eq!(parse_review("VERDICT: OK\nLooks fine.").0, "ok");
        assert_eq!(parse_review("`VERDICT: CHANGES`\n- a.ts: bug").0, "changes");
        assert_eq!(parse_review("I think it is fine").0, "unclear");
    }

    #[tokio::test]
    async fn runs_a_worker_in_its_worktree_and_reports_status() {
        let trees = Arc::new(FakeTrees::default());
        let (r, s, _d) = setup(trees.clone());
        let t2 = trees.clone();
        let fake = FakeModels::new(move |req| {
            let cwd = req.cwd.as_ref().unwrap().display().to_string();
            t2.edits.lock().insert(cwd, vec!["src/a.ts".into()]);
            Ok("done".into())
        });
        s.set_models(fake.clone());
        let v = r.dispatch(&s, "missions:start", true, json!({ "providerId": CLAUDE, "plan": plan() })).await;
        let id = v["data"]["missionId"].as_str().unwrap().to_string();
        assert!(id.starts_with('m') && id.len() == 9);
        let st = wait_done(&r, &s, &id).await;
        assert_eq!(st["nodes"]["a"]["state"], "done", "{st}");
        assert_eq!(st["nodes"]["a"]["changed"], json!(["src/a.ts"]));
        assert_eq!(st["nodes"]["a"]["branch"], format!("orbyte/{id}/a"));
        assert!(!st.to_string().contains("/fake/"), "absolute worktree path stays in the backend");
        let call = fake.calls.lock()[0].clone();
        assert!(!call.isolated);
        assert_eq!(call.provider.as_deref(), Some(CLAUDE));
        let list = r.dispatch(&s, "missions:list", true, Value::Null).await;
        assert_eq!(list["data"].as_array().unwrap().len(), 1);
        let v = r.dispatch(&s, "missions:apply", true, json!({ "missionId": id, "nodeId": "a" })).await;
        assert_eq!(v["data"], json!({ "merged": true }));
        assert_eq!(r.dispatch(&s, "missions:apply", true, json!({ "missionId": id, "nodeId": "a" })).await["code"], "VALIDATION");
        // The state file was written for crash recovery.
        assert!(s.user_data.join("missions").join("default").join(format!("{id}.json")).exists());
    }

    #[tokio::test]
    async fn failed_runs_cancel_and_busy() {
        let trees = Arc::new(FakeTrees::default());
        let (r, s, _d) = setup(trees.clone());
        s.set_models(FakeModels::new(|_| Err(AppError::new(ErrorCode::ProviderFailed, "no"))));
        let id = r.dispatch(&s, "missions:start", true, json!({ "providerId": CLAUDE, "plan": plan() })).await["data"]["missionId"].as_str().unwrap().to_string();
        let st = wait_done(&r, &s, &id).await;
        assert_eq!((st["nodes"]["a"]["state"].clone(), st["nodes"]["a"]["error"].clone()), (json!("failed"), json!("Agent run failed")));

        s.set_models(FakeModels::slow(60_000, |_| Ok("x".into())));
        let id = r.dispatch(&s, "missions:start", true, json!({ "providerId": CLAUDE, "plan": plan() })).await["data"]["missionId"].as_str().unwrap().to_string();
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(r.dispatch(&s, "missions:start", true, json!({ "providerId": CLAUDE, "plan": plan() })).await["code"], "BUSY");
        assert_eq!(r.dispatch(&s, "missions:discard", true, json!({ "missionId": id })).await["code"], "BUSY");
        assert_eq!(r.dispatch(&s, "missions:cancel", true, json!({ "missionId": id })).await["data"]["cancelled"], true);
        let st = wait_done(&r, &s, &id).await;
        assert_eq!(st["nodes"]["a"]["state"], "cancelled");
    }

    #[tokio::test]
    async fn antigravity_failure_waits_for_retry_on_claude_code() {
        let trees = Arc::new(FakeTrees::default());
        let (r, s, _d) = setup(trees.clone());
        let fake = FakeModels::new(|req| if req.provider.as_deref() == Some(AGY) { Err(AppError::new(ErrorCode::ProviderFailed, "agy broke")) } else { Ok("ok".into()) });
        s.set_models(fake.clone());
        let p = json!({ "title": "t", "context": false, "nodes": [{ "id": "ui", "title": "ui", "prompt": "restyle", "ownedPaths": ["src/renderer/a.tsx"] }], "routing": { "mode": "by-area", "frontend": { "providerId": AGY, "model": "gemini-x" } } });
        let id = r.dispatch(&s, "missions:start", true, json!({ "providerId": CLAUDE, "plan": p })).await["data"]["missionId"].as_str().unwrap().to_string();
        let mut waiting = false;
        for _ in 0..200 {
            let v = r.dispatch(&s, "missions:status", true, json!({ "missionId": id })).await;
            if v["data"]["nodes"]["ui"]["route"]["awaitingFallback"] == true {
                waiting = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(waiting);
        let bad = r.dispatch(&s, "missions:setNodeAgent", true, json!({ "missionId": id, "nodeId": "ui", "agent": { "kind": "agent-cli" } })).await;
        assert_eq!(bad["code"], "VALIDATION");
        r.dispatch(&s, "missions:setNodeAgent", true, json!({ "missionId": id, "nodeId": "ui", "agent": { "kind": "claude-code", "effort": "high" } })).await;
        let st = wait_done(&r, &s, &id).await;
        assert_eq!(st["nodes"]["ui"]["state"], "done", "{st}");
        assert_eq!(st["nodes"]["ui"]["route"]["source"], "locked");
        let calls = fake.calls.lock();
        assert_eq!(calls.iter().map(|c| c.provider.clone().unwrap()).collect::<Vec<_>>(), vec![AGY.to_string(), CLAUDE.to_string()]);
        assert_eq!(calls[0].model.as_deref(), Some("gemini-x"));
    }

    // ---- real git (mission-merge.test.ts) ----

    async fn git(root: &std::path::Path, args: &[&str]) -> String {
        let g = orbyte_core::process::which("git").unwrap();
        let mut a = vec!["-C".to_string(), root.display().to_string()];
        a.extend(args.iter().map(|s| s.to_string()));
        orbyte_core::process::run(&g.to_string_lossy(), a, &Default::default(), None).await.unwrap().stdout
    }

    #[tokio::test]
    async fn real_git_review_apply_uncommitted_and_discard() {
        if orbyte_core::process::which("git").is_none() {
            eprintln!("skipped: git not found");
            return;
        }
        let s = Services::for_tests();
        let d = tempdir();
        let root = canon(d.path());
        for a in [vec!["init", "-q"], vec!["config", "user.email", "t@t"], vec!["config", "user.name", "t"], vec!["config", "commit.gpgsign", "false"]] {
            git(&root, &a).await;
        }
        std::fs::write(root.join("a.txt"), "one\n").unwrap();
        git(&root, &["add", "-A"]).await;
        git(&root, &["commit", "-qm", "init"]).await;
        s.set_root("default", Some(root.clone()));
        add_provider(&s, CLAUDE, "Claude", "claude-code");
        s.set_shell(YesShell::new(true));
        // The worker "agent" edits files in its working folder (the worktree), like a real run would.
        s.set_models(FakeModels::new(|req| {
            let cwd = req.cwd.clone().unwrap();
            std::fs::create_dir_all(cwd.join("src")).unwrap();
            std::fs::write(cwd.join("src").join("new.txt"), "hello\n").unwrap();
            Ok("ok".into())
        }));
        let r = router();
        let v = r.dispatch(&s, "missions:start", true, json!({ "providerId": CLAUDE, "plan": plan() })).await;
        let id = v["data"]["missionId"].as_str().unwrap_or_else(|| panic!("{v}")).to_string();
        let st = wait_done(&r, &s, &id).await;
        assert_eq!(st["nodes"]["a"]["state"], "done", "{st}");
        assert_eq!(st["nodes"]["a"]["changed"], json!(["src/new.txt"]));
        assert!(!root.join("src").exists(), "the primary checkout stays clean");
        let rv = r.dispatch(&s, "missions:review", true, json!({ "missionId": id, "nodeId": "a" })).await;
        assert!(rv["data"]["patch"].as_str().unwrap().contains("+hello"), "{rv}");
        let v = r.dispatch(&s, "missions:apply", true, json!({ "missionId": id, "nodeId": "a" })).await;
        assert_eq!(v["data"], json!({ "merged": true }), "{v}");
        assert_eq!(std::fs::read_to_string(root.join("src/new.txt")).unwrap().replace("\r\n", "\n"), "hello\n");
        assert_eq!(git(&root, &["log", "--oneline"]).await.lines().count(), 1, "merged uncommitted");
        let v = r.dispatch(&s, "missions:discard", true, json!({ "missionId": id })).await;
        assert_eq!(v["data"]["removed"], 1, "{v}");
        assert!(!git(&root, &["branch", "--list"]).await.contains("orbyte/"));
        assert!(root.join("src/new.txt").exists(), "merged files stay");
    }
}
