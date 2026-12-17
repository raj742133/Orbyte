//! The plan a user reviews before any worker runs (src/shared/schemas/mission.ts). Pure data.
use once_cell::sync::Lazy;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const MISSION_MAX_NODES: usize = 20;
pub const MISSION_HARD_CAP: u32 = 3;

pub static ID: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[a-z0-9][a-z0-9-]{0,39}$").unwrap());
static MODEL_SLUG: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$").unwrap());
static ROUTE_PATTERN: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[A-Za-z0-9_@.\-/*?]+$").unwrap());
static OWNED_BAD_START: Lazy<Regex> = Lazy::new(|| Regex::new(r"^([a-zA-Z]:|[\\/])").unwrap());

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum AgentKind {
    #[serde(rename = "claude-code")]
    ClaudeCode,
    #[serde(rename = "agent-cli")]
    AgentCli,
}
impl AgentKind {
    pub fn label(self) -> &'static str {
        match self {
            AgentKind::ClaudeCode => "Claude Code",
            AgentKind::AgentCli => "Antigravity",
        }
    }
    pub fn as_str(self) -> &'static str {
        match self {
            AgentKind::ClaudeCode => "claude-code",
            AgentKind::AgentCli => "agent-cli",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Effort {
    Low,
    Medium,
    High,
    Xhigh,
    Max,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NodeAgent {
    pub kind: AgentKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<Effort>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub locked: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct RouteTarget {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<Effort>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RoutingMode {
    Off,
    ByArea,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MissionRouting {
    pub mode: RoutingMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frontend: Option<RouteTarget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default: Option<RouteTarget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub patterns: Option<Vec<String>>,
}

fn default_timeout() -> u64 {
    600_000
}
fn default_concurrency() -> u32 {
    2
}
fn default_true() -> bool {
    true
}
fn default_fix_attempts() -> u32 {
    DEFAULT_FIX_ATTEMPTS
}
fn is_default_fix_attempts(n: &u32) -> bool {
    *n == DEFAULT_FIX_ATTEMPTS
}
/// The project checks a step can run (npm scripts of these names), as in Proof Mode.
pub const STEP_CHECKS: [&str; 4] = ["lint", "typecheck", "test", "build"];
pub const DEFAULT_FIX_ATTEMPTS: u32 = 2;
pub const MAX_FIX_ATTEMPTS: u32 = 3;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct MissionNode {
    pub id: String,
    pub title: String,
    pub prompt: String,
    #[serde(default)]
    pub depends_on: Vec<String>,
    #[serde(default)]
    pub owned_paths: Vec<String>,
    #[serde(default = "default_timeout")]
    pub timeout_ms: u64,
    #[serde(default)]
    pub max_retries: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<NodeAgent>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MissionPlan {
    pub title: String,
    #[serde(default = "default_concurrency")]
    pub concurrency: u32,
    #[serde(default = "default_true")]
    pub context: bool,
    pub nodes: Vec<MissionNode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub routing: Option<MissionRouting>,
    /// After each step: run these project checks in its worktree; on a failure the step's agent gets the output and
    /// fixes it, up to `fixAttempts` times. Empty = no checks.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub checks: Vec<String>,
    #[serde(default = "default_fix_attempts", rename = "fixAttempts", skip_serializing_if = "is_default_fix_attempts")]
    pub fix_attempts: u32,
    /// After each step (and its checks): the other connected agent reviews the diff; issues it finds go back to the
    /// step's agent once.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub review: bool,
}

fn n(s: &str) -> usize {
    s.chars().count()
}

pub fn valid_owned_path(p: &str) -> bool {
    (1..=260).contains(&n(p)) && !OWNED_BAD_START.is_match(p) && !p.split(['\\', '/']).any(|s| s == "..") && !p.contains('\0')
}

fn target_errors(t: &RouteTarget, path: &str, need_provider: bool, out: &mut Vec<String>) {
    match &t.provider_id {
        Some(p) if !crate::context::is_uuid(p) => out.push(format!("{path}.providerId: Invalid uuid")),
        None if need_provider => out.push(format!("{path}.providerId: Required")),
        _ => {}
    }
    if t.model.as_deref().is_some_and(|m| !MODEL_SLUG.is_match(m)) {
        out.push(format!("{path}.model: Invalid"));
    }
}

/// Zod-equivalent parse: structure, defaults and field limits. Errors read `path: message`.
pub fn parse_plan(input: &Value) -> Result<MissionPlan, Vec<String>> {
    let plan: MissionPlan = serde_json::from_value(input.clone()).map_err(|e| vec![format!("plan: {e}")])?;
    let mut e = vec![];
    if !(1..=120).contains(&n(&plan.title)) {
        e.push("title: must be 1-120 characters".into());
    }
    if !(1..=MISSION_HARD_CAP).contains(&plan.concurrency) {
        e.push(format!("concurrency: must be between 1 and {MISSION_HARD_CAP}"));
    }
    if plan.checks.len() > STEP_CHECKS.len() || plan.checks.iter().any(|c| !STEP_CHECKS.contains(&c.as_str())) || plan.checks.iter().enumerate().any(|(i, c)| plan.checks[..i].contains(c)) {
        e.push(format!("checks: each must be one of {} (no repeats)", STEP_CHECKS.join(", ")));
    }
    if plan.fix_attempts > MAX_FIX_ATTEMPTS {
        e.push(format!("fixAttempts: must be at most {MAX_FIX_ATTEMPTS}"));
    }
    if plan.nodes.is_empty() || plan.nodes.len() > MISSION_MAX_NODES {
        e.push(format!("nodes: must have 1-{MISSION_MAX_NODES} items"));
    }
    for (i, node) in plan.nodes.iter().enumerate() {
        let p = format!("nodes.{i}");
        if !ID.is_match(&node.id) {
            e.push(format!("{p}.id: Invalid"));
        }
        if !(1..=120).contains(&n(&node.title)) {
            e.push(format!("{p}.title: must be 1-120 characters"));
        }
        if !(1..=8000).contains(&n(&node.prompt)) {
            e.push(format!("{p}.prompt: must be 1-8000 characters"));
        }
        if node.depends_on.len() > MISSION_MAX_NODES {
            e.push(format!("{p}.dependsOn: too many"));
        }
        if node.owned_paths.len() > 50 {
            e.push(format!("{p}.ownedPaths: too many"));
        }
        for (j, o) in node.owned_paths.iter().enumerate() {
            if !valid_owned_path(o) {
                e.push(format!("{p}.ownedPaths.{j}: must be a relative path inside the project"));
            }
        }
        if !(10_000..=3_600_000).contains(&node.timeout_ms) {
            e.push(format!("{p}.timeoutMs: must be between 10000 and 3600000"));
        }
        if node.max_retries > 2 {
            e.push(format!("{p}.maxRetries: must be at most 2"));
        }
        if let Some(m) = node.agent.as_ref().and_then(|a| a.model.as_deref()) {
            if !MODEL_SLUG.is_match(m) {
                e.push(format!("{p}.agent.model: Invalid"));
            }
        }
    }
    if let Some(r) = &plan.routing {
        if let Some(f) = &r.frontend {
            target_errors(f, "routing.frontend", true, &mut e);
        }
        if let Some(d) = &r.default {
            target_errors(d, "routing.default", false, &mut e);
        }
        if let Some(ps) = &r.patterns {
            if ps.is_empty() || ps.len() > 20 || ps.iter().any(|x| !(1..=120).contains(&n(x)) || !ROUTE_PATTERN.is_match(x)) {
                e.push("routing.patterns: Invalid".into());
            }
        }
        if r.mode == RoutingMode::ByArea && r.frontend.is_none() {
            e.push("routing.frontend: by-area routing needs a frontend provider".into());
        }
    }
    if e.is_empty() {
        Ok(plan)
    } else {
        Err(e)
    }
}

/// A node agent from a request (`NodeAgent.omit({ locked })`).
pub fn valid_agent(a: &NodeAgent) -> bool {
    a.locked.is_none() && a.model.as_deref().is_none_or(|m| MODEL_SLUG.is_match(m))
}
