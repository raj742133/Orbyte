//! Provider, capability and routing shapes (src/shared/schemas/providers.ts). Every capability is
//! supported | unsupported | unknown with evidence; nothing is assumed from a provider's name.
use crate::validate::{is_uuid, CLAUDE_MODEL, MODEL_SLUG};
use once_cell::sync::Lazy;
use orbyte_core::AppError;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ProviderKind {
    GradioSpace,
    GradioZerogpu,
    GradioCustom,
    AgentCli,
    ClaudeCode,
}
impl ProviderKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::GradioSpace => "gradio-space",
            Self::GradioZerogpu => "gradio-zerogpu",
            Self::GradioCustom => "gradio-custom",
            Self::AgentCli => "agent-cli",
            Self::ClaudeCode => "claude-code",
        }
    }
    pub fn parse(s: &str) -> Option<Self> {
        serde_json::from_value(Value::String(s.to_string())).ok()
    }
    pub fn is_cli(self) -> bool {
        matches!(self, Self::AgentCli | Self::ClaudeCode)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Billing {
    Free,
    Quota,
    Paid,
    #[default]
    Unknown,
}
impl Billing {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Free => "free",
            Self::Quota => "quota",
            Self::Paid => "paid",
            Self::Unknown => "unknown",
        }
    }
    pub fn rank(self) -> Option<u8> {
        match self {
            Self::Free => Some(0),
            Self::Quota => Some(1),
            Self::Paid => Some(2),
            Self::Unknown => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "kebab-case")]
pub enum Privacy {
    Local,
    HostedPrivate,
    HostedPublic,
    #[default]
    Unknown,
}
impl Privacy {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::HostedPrivate => "hosted-private",
            Self::HostedPublic => "hosted-public",
            Self::Unknown => "unknown",
        }
    }
    pub fn rank(self) -> u8 {
        match self {
            Self::Local => 0,
            Self::HostedPrivate => 1,
            Self::HostedPublic => 2,
            Self::Unknown => 3,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CapState {
    Supported,
    Unsupported,
    Unknown,
}
impl CapState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Supported => "supported",
            Self::Unsupported => "unsupported",
            Self::Unknown => "unknown",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Evidence {
    pub state: CapState,
    pub evidence: String,
    pub verified_at: Option<i64>,
}

/// A count or the literal `"unknown"`.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum NumOrUnknown {
    Num(u64),
    Unknown(UnknownLit),
}
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub enum UnknownLit {
    #[serde(rename = "unknown")]
    Unknown,
}
pub const UNKNOWN: NumOrUnknown = NumOrUnknown::Unknown(UnknownLit::Unknown);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Capabilities {
    pub streaming: Evidence,
    pub tool_calling: Evidence,
    pub vision: Evidence,
    pub cancellation: Evidence,
    pub context_window: NumOrUnknown,
    pub max_output_tokens: NumOrUnknown,
}

pub const CAPABILITY_KEYS: [&str; 4] = ["streaming", "toolCalling", "vision", "cancellation"];

impl Capabilities {
    pub fn unknown() -> Self {
        let e = || Evidence { state: CapState::Unknown, evidence: "Not verified".into(), verified_at: None };
        Self { streaming: e(), tool_calling: e(), vision: e(), cancellation: e(), context_window: UNKNOWN, max_output_tokens: UNKNOWN }
    }
    pub fn get(&self, key: &str) -> &Evidence {
        match key {
            "streaming" => &self.streaming,
            "toolCalling" => &self.tool_calling,
            "vision" => &self.vision,
            _ => &self.cancellation,
        }
    }
    pub fn set(&mut self, key: &str, e: Evidence) {
        match key {
            "streaming" => self.streaming = e,
            "toolCalling" => self.tool_calling = e,
            "vision" => self.vision = e,
            _ => self.cancellation = e,
        }
    }
    /// Stored capabilities that do not parse (or break the schema limits) fall back to unknown, never to supported.
    pub fn parse_stored(json: &str) -> Self {
        match serde_json::from_str::<Capabilities>(json) {
            Ok(c) if [&c.streaming, &c.tool_calling, &c.vision, &c.cancellation].iter().all(|e| e.evidence.chars().count() <= 500 && e.verified_at.map(|v| v >= 0).unwrap_or(true)) => c,
            _ => Self::unknown(),
        }
    }
}

pub fn capability_label(key: &str) -> &'static str {
    match key {
        "streaming" => "streaming",
        "toolCalling" => "tool calling",
        "vision" => "vision",
        _ => "cancellation",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AgentCliMode {
    Login,
    ApiKey,
    Adc,
}
impl AgentCliMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Login => "login",
            Self::ApiKey => "api-key",
            Self::Adc => "adc",
        }
    }
}

fn default_timeout() -> u64 {
    300_000
}

/// `agent-cli` target: a locally installed Antigravity CLI, resolved by the fixed name `agy` in main only.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct AgentCliTarget {
    pub command: String,
    pub mode: AgentCliMode,
    #[serde(default)]
    pub login_terms_acknowledged: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default = "default_timeout")]
    pub timeout_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum AgentMode {
    #[default]
    Propose,
    Act,
}

/// `claude-code` target: the locally installed Claude Code CLI. Orbyte never reads its credentials.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ClaudeCodeTarget {
    pub command: String,
    #[serde(default)]
    pub login_terms_acknowledged: bool,
    #[serde(default)]
    pub agent_mode: AgentMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default = "default_timeout")]
    pub timeout_ms: u64,
}

fn check_timeout(t: u64) -> Result<(), String> {
    if !(10_000..=1_800_000).contains(&t) {
        return Err("timeoutMs Number must be between 10000 and 1800000".into());
    }
    Ok(())
}

pub fn parse_agent_cli_target(target: &str) -> Result<AgentCliTarget, String> {
    let json: Value = serde_json::from_str(target).map_err(|_| "Target must be a JSON object".to_string())?;
    let t: AgentCliTarget = serde_json::from_value(json).map_err(|e| format!("target {e}"))?;
    if t.command != "agy" {
        return Err("command Invalid input: expected \"agy\"".into());
    }
    if let Some(m) = &t.model {
        if !MODEL_SLUG.is_match(m) {
            return Err("model Invalid string: must match pattern".into());
        }
    }
    check_timeout(t.timeout_ms)?;
    if t.mode == AgentCliMode::Login && !t.login_terms_acknowledged {
        return Err("loginTermsAcknowledged Login mode requires acknowledging Google's terms".into());
    }
    Ok(t)
}

pub fn parse_claude_code_target(target: &str) -> Result<ClaudeCodeTarget, String> {
    let json: Value = serde_json::from_str(target).map_err(|_| "Target must be a JSON object".to_string())?;
    let t: ClaudeCodeTarget = serde_json::from_value(json).map_err(|e| format!("target {e}"))?;
    if t.command != "claude" {
        return Err("command Invalid input: expected \"claude\"".into());
    }
    if let Some(m) = &t.model {
        if !CLAUDE_MODEL.is_match(m) {
            return Err("model Invalid string: must match pattern".into());
        }
    }
    check_timeout(t.timeout_ms)?;
    if !t.login_terms_acknowledged {
        return Err("loginTermsAcknowledged Acknowledge the sign-in terms notice first".into());
    }
    Ok(t)
}

static SPACE_ID: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,95}/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$").unwrap());
static HTTPS_URL: Lazy<Regex> = Lazy::new(|| Regex::new(r"^https://[^\s/]+(/\S*)?$").unwrap());

/// `owner/space-name` or an https URL (after trimming, 3..300 characters).
pub fn is_gradio_target(v: &str) -> bool {
    let v = v.trim();
    let n = v.chars().count();
    (3..=300).contains(&n) && (SPACE_ID.is_match(v) || HTTPS_URL.is_match(v))
}

/// `latencyMs`: a positive integer or `"unknown"`.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Latency {
    Ms(u64),
    Unknown(UnknownLit),
}
impl Default for Latency {
    fn default() -> Self {
        Latency::Unknown(UnknownLit::Unknown)
    }
}

/// `ProviderInput` (providers:add).
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ProviderInput {
    pub label: String,
    pub kind: ProviderKind,
    pub target: String,
    #[serde(default)]
    pub secret_ref_id: Option<String>,
    #[serde(default)]
    pub billing: Billing,
    #[serde(default)]
    pub privacy: Privacy,
    #[serde(default)]
    pub latency_ms: Latency,
}

impl ProviderInput {
    /// The Zod checks (trims applied in place). Errors read like the TS validation errors.
    pub fn validate(mut self) -> Result<Self, AppError> {
        let bad = |path: &str, msg: &str| AppError::validation(format!("Invalid request at {path}: {msg}"));
        self.label = self.label.trim().to_string();
        let n = self.label.chars().count();
        if n == 0 || n > 100 {
            return Err(bad("label", "label must be 1-100 characters"));
        }
        self.target = self.target.trim().to_string();
        let n = self.target.chars().count();
        if !(3..=600).contains(&n) {
            return Err(bad("target", "target must be 3-600 characters"));
        }
        if let Some(s) = &self.secret_ref_id {
            if !is_uuid(s) {
                return Err(bad("secretRefId", "Invalid UUID"));
            }
        }
        if let Latency::Ms(0) = self.latency_ms {
            return Err(bad("latencyMs", "Too small: expected number to be >0"));
        }
        match self.kind {
            ProviderKind::AgentCli => match parse_agent_cli_target(&self.target) {
                Err(m) => return Err(bad("target", &m)),
                Ok(t) if t.mode == AgentCliMode::ApiKey && self.secret_ref_id.is_none() => return Err(bad("secretRefId", "api-key mode needs a stored secret")),
                Ok(_) => {}
            },
            ProviderKind::ClaudeCode => {
                if let Err(m) = parse_claude_code_target(&self.target) {
                    return Err(bad("target", &m));
                }
            }
            _ => {
                if !is_gradio_target(&self.target) {
                    return Err(bad("target", "Expected owner/space or an https URL"));
                }
            }
        }
        Ok(self)
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Provider {
    pub id: String,
    pub label: String,
    pub kind: ProviderKind,
    pub target: String,
    pub secret_ref_id: Option<String>,
    pub billing: Billing,
    pub privacy: Privacy,
    pub latency_ms: Latency,
    pub enabled: bool,
    pub capabilities: Capabilities,
    pub quota_notice: Option<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TaskClass {
    CodeEdit,
    Explain,
    Review,
    Chat,
    General,
}
impl TaskClass {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::CodeEdit => "code-edit",
            Self::Explain => "explain",
            Self::Review => "review",
            Self::Chat => "chat",
            Self::General => "general",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Default)]
#[serde(rename_all = "kebab-case")]
pub enum PrivacyCeiling {
    LocalOnly,
    #[default]
    NoPublic,
    Any,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum BillingCeiling {
    #[default]
    Free,
    Quota,
    Paid,
}
impl BillingCeiling {
    pub fn rank(self) -> u8 {
        match self {
            Self::Free => 0,
            Self::Quota => 1,
            Self::Paid => 2,
        }
    }
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Free => "free",
            Self::Quota => "quota",
            Self::Paid => "paid",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
pub enum CapabilityKey {
    #[serde(rename = "streaming")]
    Streaming,
    #[serde(rename = "toolCalling")]
    ToolCalling,
    #[serde(rename = "vision")]
    Vision,
    #[serde(rename = "cancellation")]
    Cancellation,
}
impl CapabilityKey {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Streaming => "streaming",
            Self::ToolCalling => "toolCalling",
            Self::Vision => "vision",
            Self::Cancellation => "cancellation",
        }
    }
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct RouteRequest {
    pub prompt: String,
    #[serde(default)]
    pub task_class: Option<TaskClass>,
    #[serde(default)]
    pub provider_id: Option<String>,
    #[serde(default)]
    pub privacy_ceiling: PrivacyCeiling,
    #[serde(default)]
    pub billing_ceiling: BillingCeiling,
    #[serde(default)]
    pub max_latency_ms: Option<u64>,
    #[serde(default)]
    pub require: Vec<CapabilityKey>,
}

impl RouteRequest {
    pub fn validate(&self) -> Result<(), AppError> {
        if self.prompt.chars().count() > 20_000 {
            return Err(AppError::validation("Invalid request at prompt: Too big: expected string to have <=20000 characters"));
        }
        if let Some(p) = &self.provider_id {
            crate::validate::uuid_field("providerId", p)?;
        }
        if self.max_latency_ms == Some(0) {
            return Err(AppError::validation("Invalid request at maxLatencyMs: Too small: expected number to be >0"));
        }
        if self.require.len() > 4 {
            return Err(AppError::validation("Invalid request at require: Too big"));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Excluded {
    pub provider_id: String,
    pub label: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RouteDecision {
    pub task_class: TaskClass,
    pub classified_by: &'static str,
    pub classification_reason: String,
    pub selected_provider_id: Option<String>,
    pub selected_label: Option<String>,
    pub is_manual_override: bool,
    pub reason: String,
    pub fallbacks: Vec<String>,
    pub excluded: Vec<Excluded>,
    pub warnings: Vec<String>,
    pub routed_by: &'static str,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agent_cli_target_schema() {
        assert!(parse_agent_cli_target(r#"{"command":"agy","mode":"login"}"#).is_err());
        assert!(parse_agent_cli_target(r#"{"command":"agy","mode":"login","loginTermsAcknowledged":true}"#).is_ok());
        assert!(parse_agent_cli_target(r#"{"command":"C:\\evil.exe","mode":"adc"}"#).is_err());
        assert!(parse_agent_cli_target(r#"{"command":"agy","mode":"adc","model":"--dangerously-skip-permissions"}"#).is_err());
        assert!(parse_agent_cli_target(r#"{"command":"agy","mode":"adc","extra":1}"#).is_err());
        assert!(parse_agent_cli_target("not json").is_err());
        let t = parse_agent_cli_target(r#"{"command":"agy","mode":"adc"}"#).unwrap();
        assert_eq!(serde_json::to_string(&t).unwrap(), r#"{"command":"agy","mode":"adc","loginTermsAcknowledged":false,"timeoutMs":300000}"#);
    }

    #[test]
    fn claude_code_target_schema() {
        assert!(parse_claude_code_target(r#"{"command":"claude"}"#).is_err());
        assert!(parse_claude_code_target(r#"{"command":"claude","loginTermsAcknowledged":true}"#).is_ok());
        assert!(parse_claude_code_target(r#"{"command":"C:/x/claude.exe","loginTermsAcknowledged":true}"#).is_err());
        assert!(parse_claude_code_target(r#"{"command":"claude","loginTermsAcknowledged":true,"extra":1}"#).is_err());
        assert!(parse_claude_code_target(r#"{"command":"claude","loginTermsAcknowledged":true,"model":"--dangerous"}"#).is_err());
        assert_eq!(parse_claude_code_target(r#"{"command":"claude","loginTermsAcknowledged":true}"#).unwrap().agent_mode, AgentMode::Propose);
        assert_eq!(parse_claude_code_target(r#"{"command":"claude","loginTermsAcknowledged":true,"agentMode":"act"}"#).unwrap().agent_mode, AgentMode::Act);
        assert!(parse_claude_code_target(r#"{"command":"claude","loginTermsAcknowledged":true,"agentMode":"yolo"}"#).is_err());
        assert!(parse_claude_code_target(r#"{"command":"claude","loginTermsAcknowledged":true,"model":"opus[1m]"}"#).is_ok());
    }

    #[test]
    fn provider_input_rules() {
        let input = |v: Value| serde_json::from_value::<ProviderInput>(v).map_err(|e| AppError::validation(e.to_string())).and_then(|i| i.validate());
        let t = r#"{"command":"agy","mode":"api-key"}"#;
        assert!(input(serde_json::json!({ "label": "A", "kind": "agent-cli", "target": t })).is_err());
        assert!(input(serde_json::json!({ "label": "A", "kind": "agent-cli", "target": t, "secretRefId": "00000000-0000-4000-8000-0000000000aa" })).is_ok());
        assert!(input(serde_json::json!({ "label": "c", "kind": "claude-code", "target": r#"{"command":"claude","loginTermsAcknowledged":true}"# })).is_ok());
        assert!(input(serde_json::json!({ "label": "c", "kind": "claude-code", "target": "owner/space" })).is_err());
        assert!(input(serde_json::json!({ "label": "g", "kind": "gradio-space", "target": "owner/space" })).is_ok());
        assert!(input(serde_json::json!({ "label": "g", "kind": "gradio-space", "target": "http://x" })).is_err());
        assert!(input(serde_json::json!({ "label": "  ", "kind": "gradio-space", "target": "owner/space" })).is_err());
    }
}
