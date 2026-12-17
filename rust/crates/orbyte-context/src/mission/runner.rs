//! Runs a checked mission plan. One worktree per node, explicit timeout, retries and cancellation, ownership
//! enforcement after each attempt, skip of dependents when a node fails. Nothing is merged here: finished worktrees are
//! kept for merge review, and dependents start from the base revision (not their dependencies' output).
use super::dag::{check_parsed, ready_nodes, skipped_after, NodeState, PlanCheck};
use super::plan::{MissionNode, MissionPlan, ID};
use super::worktree::{ownership_violations, WorkerTree, WorktreeManager};
use futures::future::BoxFuture;
use futures::stream::{FuturesUnordered, StreamExt};
use orbyte_core::{AppError, AppResult, CancellationToken};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

pub struct WorkerContext {
    pub node_id: String,
    pub prompt: String,
    pub tree: WorkerTree,
    pub cancel: CancellationToken,
}
/// `Err(message)` when the worker did not complete.
pub type WorkerOutcome = Result<(), String>;
pub type RunWorker = Arc<dyn Fn(WorkerContext) -> BoxFuture<'static, WorkerOutcome> + Send + Sync>;
/// Called after every state change so a crash leaves a record. Failures here never affect the run.
pub type Save = Arc<dyn Fn(&MissionResult) + Send + Sync>;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NodeResult {
    pub state: NodeState,
    pub attempts: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub changed: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tree: Option<WorkerTree>,
    /// Set once the user merged this node's branch into the primary checkout (uncommitted there).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merged: Option<bool>,
}
impl NodeResult {
    pub fn pending() -> Self {
        Self { state: NodeState::Pending, attempts: 0, error: None, changed: vec![], tree: None, merged: None }
    }
}

/// Nodes in plan order.
#[derive(Debug, Clone, PartialEq)]
pub struct MissionResult {
    pub mission_id: String,
    pub nodes: Vec<(String, NodeResult)>,
}

impl MissionResult {
    pub fn new(mission_id: &str, plan: &MissionPlan) -> Self {
        Self { mission_id: mission_id.into(), nodes: plan.nodes.iter().map(|n| (n.id.clone(), NodeResult::pending())).collect() }
    }
    pub fn node(&self, id: &str) -> Option<&NodeResult> {
        self.nodes.iter().find(|n| n.0 == id).map(|n| &n.1)
    }
    pub fn node_mut(&mut self, id: &str) -> Option<&mut NodeResult> {
        self.nodes.iter_mut().find(|n| n.0 == id).map(|n| &mut n.1)
    }
    pub fn to_json(&self) -> Value {
        let nodes: Map<String, Value> = self.nodes.iter().map(|(k, n)| (k.clone(), serde_json::to_value(n).unwrap_or(Value::Null))).collect();
        serde_json::json!({ "missionId": self.mission_id, "nodes": nodes })
    }
    /// A state file is data on disk: validated before it is trusted (stale, truncated or edited files are refused).
    pub fn from_json(v: &Value) -> Option<Self> {
        let o = v.as_object()?;
        let mission_id = o.get("missionId")?.as_str()?.to_string();
        if !ID.is_match(&mission_id) {
            return None;
        }
        let mut nodes = vec![];
        for (k, n) in o.get("nodes")?.as_object()? {
            if !ID.is_match(k) {
                return None;
            }
            let r: NodeResult = serde_json::from_value(n.clone()).ok()?;
            if r.tree.as_ref().is_some_and(|t| !ID.is_match(&t.mission_id) || !ID.is_match(&t.node_id)) {
                return None;
            }
            nodes.push((k.clone(), r));
        }
        Some(Self { mission_id, nodes })
    }
}

pub struct MissionRunner {
    worktrees: Arc<dyn WorktreeManager>,
    run_worker: RunWorker,
    save: Option<Save>,
    cap: usize,
    live: Mutex<HashMap<String, CancellationToken>>,
    /// Serialized: two `git worktree add` calls at once can race on the repository's ref and config locks.
    create_lock: tokio::sync::Mutex<()>,
}

fn not_running() -> RunWorker {
    Arc::new(|_| Box::pin(async { Err("not running".to_string()) }))
}

impl MissionRunner {
    pub fn new(worktrees: Arc<dyn WorktreeManager>, run_worker: RunWorker, save: Option<Save>, max_concurrency: Option<usize>) -> Arc<Self> {
        Arc::new(Self { worktrees, run_worker, save, cap: max_concurrency.unwrap_or(1).max(1), live: Mutex::new(HashMap::new()), create_lock: tokio::sync::Mutex::new(()) })
    }
    /// A runner that only recovers and cleans up.
    pub fn idle(worktrees: Arc<dyn WorktreeManager>) -> Arc<Self> {
        Self::new(worktrees, not_running(), None, None)
    }

    /// Cancels a running mission; running workers get a cancelled token.
    pub fn cancel(&self, mission_id: &str) -> bool {
        match self.live.lock().get(mission_id) {
            Some(t) => {
                t.cancel();
                true
            }
            None => false,
        }
    }

    async fn attempt(self: Arc<Self>, mission_id: String, node: MissionNode, result: Arc<Mutex<MissionResult>>, signal: CancellationToken) -> NodeState {
        let set = |f: &dyn Fn(&mut NodeResult)| {
            if let Some(r) = result.lock().node_mut(&node.id) {
                f(r);
            }
        };
        let mut state = NodeState::Failed;
        for n in 0..=node.max_retries {
            if signal.is_cancelled() {
                return NodeState::Cancelled;
            }
            set(&|r| r.attempts = n + 1);
            let created = {
                let _g = self.create_lock.lock().await;
                self.worktrees.create(&mission_id, &node.id).await
            };
            let tree = match created {
                Ok(t) => t,
                Err(e) => {
                    let m = e.message.clone();
                    set(&|r| r.error = Some(m.clone()));
                    state = NodeState::Failed;
                    continue;
                }
            };
            let child = signal.child_token();
            let timed_out = Arc::new(AtomicBool::new(false));
            let (c2, t2, ms) = (child.clone(), timed_out.clone(), node.timeout_ms);
            let timer = tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(ms)).await;
                t2.store(true, Ordering::SeqCst);
                c2.cancel();
            });
            let outcome = (self.run_worker)(WorkerContext { node_id: node.id.clone(), prompt: node.prompt.clone(), tree: tree.clone(), cancel: child }).await;
            timer.abort();
            let (st, err): (NodeState, Option<String>) = if signal.is_cancelled() {
                (NodeState::Cancelled, Some("Cancelled".into()))
            } else if timed_out.load(Ordering::SeqCst) {
                (NodeState::Failed, Some(format!("Timed out after {} ms", node.timeout_ms)))
            } else if let Err(e) = outcome {
                (NodeState::Failed, Some(e))
            } else {
                match self.worktrees.changed_files(&tree).await {
                    Err(e) => (NodeState::Failed, Some(e.message)),
                    Ok(changed) => {
                        let bad = ownership_violations(&changed, &node.owned_paths);
                        set(&|r| r.changed = changed.clone());
                        if bad.is_empty() {
                            set(&|r| {
                                r.error = None;
                                r.tree = Some(tree.clone());
                            });
                            return NodeState::Done; // keep the worktree for merge review
                        }
                        (NodeState::Failed, Some(format!("Changed files outside its owned paths: {}", bad.iter().take(5).cloned().collect::<Vec<_>>().join(", "))))
                    }
                }
            };
            set(&|r| r.error = err.clone());
            state = st;
            // A failed or cancelled attempt leaves nothing behind; a retry starts from a clean copy.
            let _ = self.worktrees.remove(&tree).await;
            if state == NodeState::Cancelled {
                return state;
            }
        }
        state
    }

    pub async fn run(self: &Arc<Self>, mission_id: &str, plan: &MissionPlan) -> AppResult<MissionResult> {
        let plan = match check_parsed(plan.clone()) {
            PlanCheck::Ok { plan, .. } => plan,
            PlanCheck::Err(e) => return Err(crate::validation(format!("Invalid mission plan: {}", e.join(" ")))),
        };
        let signal = CancellationToken::new();
        {
            let mut live = self.live.lock();
            if live.contains_key(mission_id) {
                return Err(AppError::busy("This mission is already running."));
            }
            live.insert(mission_id.into(), signal.clone());
        }
        let mut state: HashMap<String, NodeState> = plan.nodes.iter().map(|n| (n.id.clone(), NodeState::Pending)).collect();
        let result = Arc::new(Mutex::new(MissionResult::new(mission_id, &plan)));
        let sync = |state: &HashMap<String, NodeState>| {
            let snapshot = {
                let mut r = result.lock();
                for (id, s) in state {
                    if let Some(n) = r.node_mut(id) {
                        n.state = *s;
                    }
                }
                r.clone()
            };
            if let Some(save) = &self.save {
                let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| save(&snapshot)));
            }
        };
        let slots = (plan.concurrency as usize).min(self.cap);
        let mut running: FuturesUnordered<BoxFuture<'static, (String, NodeState)>> = FuturesUnordered::new();
        loop {
            if signal.is_cancelled() {
                for s in state.values_mut() {
                    if *s == NodeState::Pending {
                        *s = NodeState::Cancelled;
                    }
                }
            } else {
                for id in skipped_after(&plan, &state) {
                    state.insert(id, NodeState::Skipped);
                }
                for id in ready_nodes(&plan, &state, slots.saturating_sub(running.len())) {
                    state.insert(id.clone(), NodeState::Running);
                    let node = plan.nodes.iter().find(|n| n.id == id).unwrap().clone();
                    let fut = self.clone().attempt(mission_id.to_string(), node, result.clone(), signal.clone());
                    running.push(Box::pin(async move { (id, fut.await) }));
                }
            }
            sync(&state);
            match running.next().await {
                None => break,
                Some((id, s)) => {
                    state.insert(id, if matches!(s, NodeState::Running | NodeState::Pending) { NodeState::Failed } else { s });
                    sync(&state);
                }
            }
        }
        self.live.lock().remove(mission_id);
        let r = result.lock().clone();
        Ok(r)
    }

    /// After a crash: unfinished nodes are marked interrupted, and the worktrees still on disk are listed.
    pub async fn recover(&self, previous: &MissionResult) -> (MissionResult, Vec<WorkerTree>) {
        let mut result = previous.clone();
        for (_, r) in result.nodes.iter_mut() {
            if r.state == NodeState::Running {
                r.state = NodeState::Failed;
                r.error = Some("Interrupted by an app restart".into());
            } else if r.state == NodeState::Pending {
                r.state = NodeState::Cancelled;
            }
        }
        let leftovers = self.worktrees.leftovers().await.into_iter().filter(|t| t.mission_id == previous.mission_id).collect();
        (result, leftovers)
    }

    /// Removes every worktree and branch of a mission. The caller asks the user first.
    pub async fn cleanup(&self, mission_id: &str) -> AppResult<usize> {
        let trees: Vec<WorkerTree> = self.worktrees.leftovers().await.into_iter().filter(|t| t.mission_id == mission_id).collect();
        for t in &trees {
            self.worktrees.remove(t).await?;
        }
        Ok(trees.len())
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::super::plan::parse_plan;
    use super::super::worktree::{MergeResult, Preflight};
    use super::*;
    use async_trait::async_trait;
    use serde_json::json;

    /// In-memory worktrees: each tree's "changed files" are what the worker writes into `edits`.
    #[derive(Default)]
    pub struct FakeTrees {
        pub trees: Mutex<Vec<WorkerTree>>,
        pub edits: Mutex<HashMap<String, Vec<String>>>,
        pub created: Mutex<usize>,
        pub removed: Mutex<usize>,
    }
    #[async_trait]
    impl WorktreeManager for FakeTrees {
        async fn preflight(&self) -> AppResult<Preflight> {
            Ok(Preflight { is_repo: true, has_commit: true, primary_dirty: vec![] })
        }
        async fn create(&self, m: &str, n: &str) -> AppResult<WorkerTree> {
            *self.created.lock() += 1;
            let t = WorkerTree { mission_id: m.into(), node_id: n.into(), path: format!("/fake/{m}/{n}"), branch: format!("orbyte/{m}/{n}"), base_sha: "0".repeat(40) };
            self.trees.lock().push(t.clone());
            self.edits.lock().insert(t.path.clone(), vec![]);
            Ok(t)
        }
        async fn changed_files(&self, t: &WorkerTree) -> AppResult<Vec<String>> {
            Ok(self.edits.lock().get(&t.path).cloned().unwrap_or_default())
        }
        async fn remove(&self, t: &WorkerTree) -> AppResult<()> {
            *self.removed.lock() += 1;
            self.trees.lock().retain(|x| x.path != t.path);
            Ok(())
        }
        async fn leftovers(&self) -> Vec<WorkerTree> {
            self.trees.lock().clone()
        }
        async fn diff(&self, t: &WorkerTree) -> AppResult<(String, bool)> {
            let files = self.edits.lock().get(&t.path).cloned().unwrap_or_default();
            Ok((files.iter().map(|f| format!("diff --git a/{f} b/{f}\n+changed {f}\n")).collect(), false))
        }
        async fn commit_all(&self, _t: &WorkerTree, _m: &str) -> AppResult<bool> {
            Ok(true)
        }
        async fn merge_into_primary(&self, _t: &WorkerTree, _c: &[String]) -> AppResult<MergeResult> {
            Ok(MergeResult::ok())
        }
    }

    fn plan(v: Value) -> MissionPlan {
        parse_plan(&v).unwrap()
    }
    fn worker(trees: Arc<FakeTrees>, f: impl Fn(&WorkerContext, u32) -> (Vec<&'static str>, WorkerOutcome, u64) + Send + Sync + 'static) -> RunWorker {
        let calls = Arc::new(Mutex::new(0u32));
        let f = Arc::new(f);
        Arc::new(move |ctx: WorkerContext| {
            let (trees, f, calls) = (trees.clone(), f.clone(), calls.clone());
            Box::pin(async move {
                let n = {
                    let mut c = calls.lock();
                    *c += 1;
                    *c
                };
                let (edits, out, wait) = f(&ctx, n);
                trees.edits.lock().insert(ctx.tree.path.clone(), edits.into_iter().map(str::to_string).collect());
                if wait > 0 {
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_millis(wait)) => {}
                        _ = ctx.cancel.cancelled() => return Err("aborted".into()),
                    }
                }
                out
            })
        })
    }

    #[tokio::test]
    async fn ownership_failure_removes_the_tree_and_skips_dependents() {
        let trees = Arc::new(FakeTrees::default());
        let w = worker(trees.clone(), |c, _| (if c.node_id == "a" { vec!["src/a.ts", "README.md"] } else { vec![] }, Ok(()), 0));
        let r = MissionRunner::new(trees.clone(), w, None, None);
        let p = plan(json!({ "title": "t", "nodes": [{ "id": "a", "title": "a", "prompt": "p", "ownedPaths": ["src"] }, { "id": "b", "title": "b", "prompt": "p", "dependsOn": ["a"] }] }));
        let res = r.run("m1", &p).await.unwrap();
        assert_eq!(res.node("a").unwrap().state, NodeState::Failed);
        assert!(res.node("a").unwrap().error.as_deref().unwrap().contains("README.md"));
        assert_eq!(res.node("b").unwrap().state, NodeState::Skipped);
        assert!(trees.trees.lock().is_empty());
    }

    #[tokio::test]
    async fn done_keeps_its_tree_no_owned_paths_may_change_nothing() {
        let trees = Arc::new(FakeTrees::default());
        let w = worker(trees.clone(), |c, _| (if c.node_id == "a" { vec!["src/a.ts"] } else { vec!["x"] }, Ok(()), 0));
        let r = MissionRunner::new(trees.clone(), w, None, None);
        let p = plan(json!({ "title": "t", "nodes": [{ "id": "a", "title": "a", "prompt": "p", "ownedPaths": ["src"] }, { "id": "b", "title": "b", "prompt": "p" }] }));
        let res = r.run("m1", &p).await.unwrap();
        assert_eq!(res.node("a").unwrap().state, NodeState::Done);
        assert_eq!(res.node("a").unwrap().changed, vec!["src/a.ts"]);
        assert!(res.node("a").unwrap().tree.is_some());
        assert_eq!(res.node("b").unwrap().state, NodeState::Failed);
        assert_eq!(trees.trees.lock().len(), 1);
    }

    #[tokio::test]
    async fn timeout_and_retry() {
        let trees = Arc::new(FakeTrees::default());
        let w = worker(trees.clone(), |_, n| (vec![], if n == 1 { Err("boom".into()) } else { Ok(()) }, 0));
        let r = MissionRunner::new(trees.clone(), w, None, None);
        let p = plan(json!({ "title": "t", "nodes": [{ "id": "a", "title": "a", "prompt": "p", "maxRetries": 1 }] }));
        let res = r.run("m1", &p).await.unwrap();
        assert_eq!((res.node("a").unwrap().state, res.node("a").unwrap().attempts), (NodeState::Done, 2));
        assert_eq!(*trees.created.lock(), 2);

        let w = worker(trees.clone(), |_, _| (vec![], Ok(()), 60_000));
        let r = MissionRunner::new(trees.clone(), w, None, None);
        let mut p = plan(json!({ "title": "t", "nodes": [{ "id": "a", "title": "a", "prompt": "p" }] }));
        p.nodes[0].timeout_ms = 50; // below the schema minimum, set directly to keep the test fast
        let res = r.run("m2", &p).await.unwrap();
        assert_eq!(res.node("a").unwrap().error.as_deref(), Some("Timed out after 50 ms"));
        assert!(trees.trees.lock().iter().all(|t| t.mission_id != "m2"));
    }

    #[tokio::test]
    async fn cancel_stops_running_and_pending() {
        let trees = Arc::new(FakeTrees::default());
        let w = worker(trees.clone(), |_, _| (vec![], Ok(()), 60_000));
        let saved = Arc::new(Mutex::new(0));
        let s2 = saved.clone();
        let r = MissionRunner::new(trees.clone(), w, Some(Arc::new(move |_| *s2.lock() += 1)), None);
        let p = plan(json!({ "title": "t", "nodes": [{ "id": "a", "title": "a", "prompt": "p" }, { "id": "b", "title": "b", "prompt": "p", "dependsOn": ["a"] }] }));
        let (r2, p2) = (r.clone(), p.clone());
        let h = tokio::spawn(async move { r2.run("m1", &p2).await });
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(r.run("m1", &p).await.is_err(), "already running");
        assert!(r.cancel("m1"));
        let res = h.await.unwrap().unwrap();
        assert_eq!(res.node("a").unwrap().state, NodeState::Cancelled);
        assert_eq!(res.node("b").unwrap().state, NodeState::Cancelled);
        assert!(trees.trees.lock().is_empty());
        assert!(*saved.lock() > 1);
        assert!(!r.cancel("m1"));
    }

    #[tokio::test]
    async fn concurrency_is_capped() {
        for (cap, expect_overlap) in [(None, false), (Some(2), true)] {
            let trees = Arc::new(FakeTrees::default());
            let active = Arc::new(Mutex::new((0, 0)));
            let a2 = active.clone();
            let t2 = trees.clone();
            let w: RunWorker = Arc::new(move |ctx: WorkerContext| {
                let (a, _t) = (a2.clone(), t2.clone());
                Box::pin(async move {
                    {
                        let mut g = a.lock();
                        g.0 += 1;
                        g.1 = g.1.max(g.0);
                    }
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    a.lock().0 -= 1;
                    let _ = ctx;
                    Ok(())
                })
            });
            let r = MissionRunner::new(trees, w, None, cap);
            let p = plan(json!({ "title": "t", "concurrency": 2, "nodes": [{ "id": "a", "title": "a", "prompt": "p", "ownedPaths": ["a"] }, { "id": "b", "title": "b", "prompt": "p", "ownedPaths": ["b"] }] }));
            r.run("m1", &p).await.unwrap();
            assert_eq!(active.lock().1 > 1, expect_overlap);
        }
    }

    #[tokio::test]
    async fn recover_and_cleanup() {
        let trees = Arc::new(FakeTrees::default());
        trees.create("m1", "a").await.unwrap();
        trees.create("m2", "a").await.unwrap();
        let r = MissionRunner::idle(trees.clone());
        let mut prev = MissionResult { mission_id: "m1".into(), nodes: vec![("a".into(), NodeResult::pending()), ("b".into(), NodeResult::pending())] };
        prev.nodes[0].1.state = NodeState::Running;
        let (res, left) = r.recover(&prev).await;
        assert_eq!(res.node("a").unwrap().error.as_deref(), Some("Interrupted by an app restart"));
        assert_eq!(res.node("b").unwrap().state, NodeState::Cancelled);
        assert_eq!(left.len(), 1);
        assert_eq!(r.cleanup("m1").await.unwrap(), 1);
        assert_eq!(trees.trees.lock().len(), 1);
        let json = res.to_json();
        assert_eq!(MissionResult::from_json(&json), Some(res));
        assert!(MissionResult::from_json(&json!({ "missionId": "../x", "nodes": {} })).is_none());
    }

    #[tokio::test]
    async fn rejects_an_invalid_plan_before_creating_anything() {
        let trees = Arc::new(FakeTrees::default());
        let r = MissionRunner::idle(trees.clone());
        let mut p = plan(json!({ "title": "t", "nodes": [{ "id": "a", "title": "a", "prompt": "p" }] }));
        p.nodes[0].depends_on = vec!["a".into()];
        assert!(r.run("m1", &p).await.is_err());
        assert_eq!(*trees.created.lock(), 0);
    }
}
