//! Collaborators that live outside this crate (dialogs, project memory, skills, the preview MCP server, OS
//! notifications). The app crate installs them with `crate::set_hooks`; an absent hook behaves like the absent
//! optional dependency of the TS task runner (skipped).
use futures::future::BoxFuture;
use orbyte_core::{AppResult, Services};
use serde_json::Value;
use std::path::PathBuf;
use std::sync::Arc;

/// Project memory injected into a run (context/injection.ts `ContextInjection`, the fields the runner reads).
#[derive(Debug, Clone, Default)]
pub struct ContextInjection {
    pub text: String,
    /// `{name, ...}` objects, recorded as given.
    pub parts: Vec<Value>,
    pub dropped: Value,
    pub flags: Vec<String>,
    /// Set when the user's constraints cannot fit: the run is refused with this text.
    pub blocked: Option<String>,
    pub handoff_from: Option<String>,
}

/// Memory approved once for a whole mission (OUC-5): used as is, nothing is read from the workspace.
#[derive(Debug, Clone)]
pub struct PinnedContext {
    pub text: String,
    pub parts: Vec<Value>,
    pub dropped: Value,
    pub flags: Vec<String>,
    pub mission_id: String,
}

pub type Fut<T> = BoxFuture<'static, T>;

#[derive(Clone, Default)]
pub struct AgentHooks {
    /// First run in a folder per app launch: the native "Run an agent in this folder?" dialog.
    pub confirm_workspace: Option<Arc<dyn Fn(PathBuf) -> Fut<bool> + Send + Sync>>,
    /// `--mcp-config` JSON of the project's loopback preview MCP server (Claude Code), or None.
    pub mcp_config: Option<Arc<dyn Fn(String) -> Fut<Option<String>> + Send + Sync>>,
    /// Notes from enabled skills matching the prompt, for the run's folder: (root, prompt) -> (lines, names).
    /// The diagram hint is added by this crate.
    pub skill_context: Option<Arc<dyn Fn(PathBuf, String) -> Fut<(Vec<String>, Vec<String>)> + Send + Sync>>,
    /// Approved project memory: (root, budget, handoff (text, from)).
    pub context: Option<Arc<dyn Fn(PathBuf, usize, Option<(String, String)>) -> Fut<AppResult<ContextInjection>> + Send + Sync>>,
    pub write_handoff: Option<Arc<dyn Fn(PathBuf, String) -> Fut<()> + Send + Sync>>,
    pub ensure_memory: Option<Arc<dyn Fn(PathBuf) -> Fut<()> + Send + Sync>>,
    /// Records Orbyte-observed facts in STATE.md: (root, facts, task id) -> recorded.
    pub observe: Option<Arc<dyn Fn(PathBuf, Vec<String>, String) -> Fut<bool> + Send + Sync>>,
    /// After a completed run that changed files: (root, provider id, task id, prompt). Fire-and-forget.
    pub auto_draft: Option<Arc<dyn Fn(PathBuf, String, String, String) + Send + Sync>>,
    /// A run ended (task id, status): OS notification when the window is not focused. Structured fields only.
    pub notify_task_end: Option<Arc<dyn Fn(String, String) + Send + Sync>>,
    /// Antigravity test tools: the "Add to Antigravity" confirmation dialog.
    pub confirm_agy_tools: Option<Arc<dyn Fn() -> Fut<bool> + Send + Sync>>,
}

pub(crate) fn hooks(services: &Services) -> Arc<parking_lot::RwLock<AgentHooks>> {
    services.singleton("agents:hooks", || parking_lot::RwLock::new(AgentHooks::default()))
}

/// Installs the app's collaborators (replaces any installed before).
pub fn set_hooks(services: &Services, h: AgentHooks) {
    *hooks(services).write() = h;
}

/// The installed collaborators (a copy).
pub fn get(services: &Services) -> AgentHooks {
    hooks(services).read().clone()
}
