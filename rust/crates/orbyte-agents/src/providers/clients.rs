//! Provider -> ModelClient (providers/clients.ts), plus the pure parts of providers/gradio.ts. Only the Claude Code and
//! Antigravity CLI adapters run tasks; Gradio kinds fail clearly, as in the TS build.
use super::agent_cli::{AgentCliClient, AgentCliDeps};
use super::claude_code::{ClaudeCodeClient, ClaudeCodeDeps, Resume};
use super::schema::{parse_agent_cli_target, parse_claude_code_target, AgentCliMode, Provider, ProviderKind};
use super::turn::*;
use crate::agent::runtime::ModelClient;
use once_cell::sync::Lazy;
use orbyte_core::{AppError, AppResult, ErrorCode};
use regex::Regex;
use serde_json::Value;
use std::path::PathBuf;
use std::sync::Arc;

#[derive(Default)]
pub struct ClientDeps {
    pub cwd: PathBuf,
    pub on_run: Option<OnRun>,
    pub on_step: Option<OnStep>,
    pub on_open_file: Option<OnOpenFile>,
    pub on_point_at: Option<OnPointAt>,
    pub resolve: Option<Resolve>,
    pub base_env: Option<Vec<(String, String)>>,
    pub pass_env: Vec<Regex>,
    pub mcp_config: Option<McpConfig>,
    pub test_tools: Option<TestTools>,
    pub isolated: bool,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub add_dirs: Vec<String>,
    pub lean: bool,
    pub resume: Option<Resume>,
}

/// `reveal` reads a stored secret by its reference id (main process only).
pub fn model_client_for(p: &Provider, deps: ClientDeps, reveal: &dyn Fn(&str) -> AppResult<Option<String>>) -> AppResult<Arc<dyn ModelClient>> {
    let invalid = || AppError::new(ErrorCode::ProviderFailed, "The stored provider target is invalid");
    match p.kind {
        ProviderKind::ClaudeCode => {
            let mut t = parse_claude_code_target(&p.target).map_err(|_| invalid())?;
            if deps.model.is_some() {
                t.model = deps.model.clone();
            }
            let mut d = ClaudeCodeDeps::new(t);
            d.effort = deps.effort;
            d.add_dirs = deps.add_dirs;
            d.cwd = Some(deps.cwd);
            d.on_run = deps.on_run;
            d.on_step = deps.on_step;
            d.resolve = deps.resolve;
            d.base_env = deps.base_env;
            d.pass_env = deps.pass_env;
            d.mcp_config = deps.mcp_config;
            d.test_tools = deps.test_tools;
            d.isolated = deps.isolated;
            d.lean = deps.lean;
            d.resume = deps.resume;
            Ok(Arc::new(ClaudeCodeClient::new(d)))
        }
        ProviderKind::AgentCli => {
            let mut t = parse_agent_cli_target(&p.target).map_err(|_| invalid())?;
            if deps.model.is_some() {
                t.model = deps.model.clone();
            }
            // The key is read once per task and lives only in this client and the child's environment.
            let key = match (&t.mode, &p.secret_ref_id) {
                (AgentCliMode::ApiKey, Some(id)) => reveal(id)?,
                _ => None,
            };
            let mut d = AgentCliDeps::new(t);
            d.effort = deps.effort;
            d.add_dirs = deps.add_dirs;
            d.api_key = key;
            d.cwd = Some(deps.cwd);
            d.on_run = deps.on_run;
            d.on_step = deps.on_step;
            d.on_open_file = deps.on_open_file;
            d.on_point_at = deps.on_point_at;
            d.resolve = deps.resolve;
            d.base_env = deps.base_env;
            d.pass_env = deps.pass_env;
            d.lean = deps.lean;
            Ok(Arc::new(AgentCliClient::new(d)))
        }
        other => Err(AppError::new(ErrorCode::ProviderFailed, format!("Tasks cannot run with a {} provider yet", other.as_str()))),
    }
}

// ---- gradio.ts (pure parts) ---------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GradioErrorKind {
    QueueFull,
    Quota,
    Auth,
    ColdStart,
    Timeout,
    Cancelled,
    Transport,
    Application,
    Unknown,
}

static AUTH: Lazy<Regex> = Lazy::new(|| Regex::new(r"\b(unauthori[sz]ed|forbidden|invalid (user )?token|not logged in)\b").unwrap());
static QUOTA: Lazy<Regex> = Lazy::new(|| Regex::new(r"\b(quota|gpu (time|limit)|exceeded your)\b").unwrap());
static QUEUE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(queue is (full|too long)|queue full|too many (users|requests)|max(imum)? queue|currently busy)").unwrap());
static COLD: Lazy<Regex> = Lazy::new(|| Regex::new(r"(sleeping|starting|building|cold start|loading model|runtime error.*starting)").unwrap());
static TRANSPORT: Lazy<Regex> = Lazy::new(|| Regex::new(r"(connection errored out|econnreset|econnrefused|enotfound|etimedout|fetch failed|network|socket|eai_again|5\d\d)").unwrap());
static TIMEOUT: Lazy<Regex> = Lazy::new(|| Regex::new(r"timeout|timed out").unwrap());

/// Classifies a Gradio failure (an error object or a message) into a retry class.
pub fn classify_gradio_failure(input: &Value) -> GradioErrorKind {
    let o = input.as_object();
    let status = o.and_then(|o| o.get("status").or_else(|| o.get("statusCode"))).and_then(|v| v.as_f64().or_else(|| v.as_str().and_then(|s| s.parse().ok()))).unwrap_or(f64::NAN);
    let mut parts: Vec<&str> = vec![];
    if let Some(o) = o {
        for k in ["message", "code", "title"] {
            if let Some(s) = o.get(k).and_then(Value::as_str) {
                parts.push(s);
            }
        }
    }
    if let Some(s) = input.as_str() {
        parts.push(s);
    }
    let text = parts.join(" ").to_lowercase();
    if text.contains("validation_error") {
        return GradioErrorKind::Application;
    }
    if status == 401.0 || status == 403.0 || AUTH.is_match(&text) {
        return GradioErrorKind::Auth;
    }
    if QUOTA.is_match(&text) {
        return GradioErrorKind::Quota;
    }
    if QUEUE.is_match(&text) || status == 429.0 {
        return GradioErrorKind::QueueFull;
    }
    if COLD.is_match(&text) {
        return GradioErrorKind::ColdStart;
    }
    if TRANSPORT.is_match(&text) || (500.0..600.0).contains(&status) {
        return GradioErrorKind::Transport;
    }
    if TIMEOUT.is_match(&text) {
        return GradioErrorKind::Timeout;
    }
    GradioErrorKind::Unknown
}

pub struct RetryPolicy {
    pub max_attempts: u32,
    pub base_delay_ms: u64,
    pub max_delay_ms: u64,
}
pub const DEFAULT_RETRY: RetryPolicy = RetryPolicy { max_attempts: 3, base_delay_ms: 1_000, max_delay_ms: 15_000 };

/// Full-jitter exponential backoff.
pub fn backoff_ms(attempt: u32, p: &RetryPolicy, random: f64) -> u64 {
    let exp = p.base_delay_ms.saturating_mul(1u64 << attempt.saturating_sub(1).min(40));
    (random * p.max_delay_ms.min(exp) as f64).floor() as u64
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn gradio_classification() {
        assert_eq!(classify_gradio_failure(&json!({ "status": 401 })), GradioErrorKind::Auth);
        assert_eq!(classify_gradio_failure(&json!({ "message": "You have exceeded your GPU quota" })), GradioErrorKind::Quota);
        assert_eq!(classify_gradio_failure(&json!({ "status": 429 })), GradioErrorKind::QueueFull);
        assert_eq!(classify_gradio_failure(&json!("Space is sleeping")), GradioErrorKind::ColdStart);
        assert_eq!(classify_gradio_failure(&json!({ "status": 503 })), GradioErrorKind::Transport);
        assert_eq!(classify_gradio_failure(&json!({ "code": "validation_error", "status": 422 })), GradioErrorKind::Application);
        assert_eq!(classify_gradio_failure(&json!("request timed out")), GradioErrorKind::Timeout);
        assert_eq!(classify_gradio_failure(&json!(null)), GradioErrorKind::Unknown);
        assert_eq!(backoff_ms(1, &DEFAULT_RETRY, 0.5), 500);
        assert_eq!(backoff_ms(10, &DEFAULT_RETRY, 0.999), 14_985);
    }

    #[test]
    fn non_cli_kinds_fail_clearly() {
        let p = Provider {
            id: "x".into(),
            label: "g".into(),
            kind: ProviderKind::GradioSpace,
            target: "owner/space".into(),
            secret_ref_id: None,
            billing: crate::providers::schema::Billing::Free,
            privacy: crate::providers::schema::Privacy::Unknown,
            latency_ms: Default::default(),
            enabled: true,
            capabilities: crate::providers::schema::Capabilities::unknown(),
            quota_notice: None,
            created_at: 0,
        };
        let e = model_client_for(&p, ClientDeps::default(), &|_| Ok(None)).err().unwrap();
        assert!(e.message.contains("Tasks cannot run with a gradio-space provider yet"));
    }
}
