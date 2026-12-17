//! What each agent CLI can run for the signed-in account: its plan (when the CLI reports one), its models and the
//! efforts each model takes. Read from the CLIs themselves where they expose it:
//! - Antigravity: `agy models` lists the models the account's plan includes, one `slug<TAB>label` per line. Slugs that
//!   end in an effort (`-low`, `-high`, ...) are grouped under their base model, which runs with `--effort`.
//! - Claude Code: `claude auth status --json` reports `subscriptionType` / `planTier`. Claude Code has no command that
//!   lists models, so the model list is Orbyte's built-in one and `source` says so; the CLI refuses a model the plan
//!   does not include, and Orbyte shows that error.
//! Fixed argv only, never a shell, short timeouts. Only the plan name, model ids/labels and efforts leave this module.
use crate::tools::{Exec, Resolve};
use once_cell::sync::Lazy;
use regex::Regex;
use serde::Serialize;
use std::time::Duration;

/// Efforts in the order pickers show them.
pub const EFFORT_ORDER: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];
/// Claude Code `--effort` levels.
pub const CLAUDE_EFFORTS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];
/// Built-in Claude list (Claude Code has no command that lists models). Opus 5.5 first: Claude Code's default on every
/// plan. Fable can bill to usage credits instead of the plan's limits, depending on plan (Claude Code model docs).
pub const CLAUDE_MODELS: [(&str, &str); 6] = [
    ("claude-opus-5-5", "Opus 5.5"),
    ("claude-sonnet-5-5", "Sonnet 5.5"),
    ("claude-fable-5-2", "Fable 5.2 (may use usage credits)"),
    ("claude-opus-5", "Opus 5"),
    ("claude-sonnet-5", "Sonnet 5"),
    ("claude-haiku-4-5-20251001", "Haiku 4.5"),
];

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct AgentModel {
    pub id: String,
    pub label: String,
    pub efforts: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentCatalogEntry {
    /// `claude-code` or `agent-cli` (the provider kinds).
    pub kind: &'static str,
    pub installed: bool,
    pub signed_in: Option<bool>,
    /// The plan as the CLI names it (`pro`, `max`, ...); None when the CLI does not say.
    pub plan: Option<String>,
    pub models: Vec<AgentModel>,
    /// `cli` = listed by the CLI for this account; `built-in` = Orbyte's list; `none` = could not be read.
    pub source: &'static str,
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct AgentCatalog {
    pub agents: Vec<AgentCatalogEntry>,
}

static SLUG: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$").unwrap());
static EFFORT_SUFFIX: Lazy<Regex> = Lazy::new(|| Regex::new(r"^(.+)-(low|medium|high|xhigh|max)$").unwrap());
static LABEL_EFFORT: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)\s*\((low|medium|high|xhigh|x-high|max)\)\s*$").unwrap());
static PLAN: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[A-Za-z0-9 _.-]{1,40}$").unwrap());

fn effort_rank(e: &str) -> usize {
    EFFORT_ORDER.iter().position(|x| *x == e).unwrap_or(EFFORT_ORDER.len())
}

/// Parses `agy models`: `slug<TAB>label` lines (other lines, like "Fetching available models...", are skipped).
/// Effort variants are folded into one model whose `efforts` lists them, lowest first.
pub fn parse_agy_models(stdout: &str) -> Vec<AgentModel> {
    let mut out: Vec<AgentModel> = Vec::new();
    for line in stdout.lines() {
        let Some((slug, label)) = line.split_once('\t') else { continue };
        let (slug, label) = (slug.trim(), label.trim());
        if !SLUG.is_match(slug) || out.len() >= 40 {
            continue;
        }
        let label: String = label.chars().filter(|c| !c.is_control()).take(80).collect();
        let (base, effort) = match EFFORT_SUFFIX.captures(slug) {
            Some(c) => (c[1].to_string(), Some(c[2].to_string())),
            None => (slug.to_string(), None),
        };
        let base_label = {
            let l = LABEL_EFFORT.replace(&label, "").trim().to_string();
            if l.is_empty() { base.clone() } else { l }
        };
        match out.iter_mut().find(|m| m.id == base) {
            Some(m) => {
                if let Some(e) = effort {
                    if !m.efforts.contains(&e) {
                        m.efforts.push(e);
                    }
                }
            }
            None => out.push(AgentModel { id: base, label: base_label, efforts: effort.into_iter().collect() }),
        }
    }
    for m in &mut out {
        m.efforts.sort_by_key(|e| effort_rank(e));
    }
    out
}

/// `claude auth status --json` → the plan name (`subscriptionType`, else `planTier`), lower-cased.
pub fn claude_plan(stdout: &str) -> Option<String> {
    let v: serde_json::Value = serde_json::from_str(stdout.trim()).ok()?;
    let p = ["subscriptionType", "planTier"].iter().find_map(|k| v.get(*k).and_then(|x| x.as_str()).filter(|s| !s.trim().is_empty()))?;
    let p = p.trim().to_lowercase();
    PLAN.is_match(&p).then_some(p)
}

/// Claude Code signed in with an API key (Console) reports `authMethod` other than `claude.ai`.
fn claude_auth_method(stdout: &str) -> Option<String> {
    let v: serde_json::Value = serde_json::from_str(stdout.trim()).ok()?;
    v.get("authMethod").and_then(|x| x.as_str()).map(|s| s.to_lowercase())
}

fn claude_models() -> Vec<AgentModel> {
    CLAUDE_MODELS
        .iter()
        .map(|(id, label)| AgentModel {
            id: (*id).into(),
            label: (*label).into(),
            // Haiku takes no effort setting.
            efforts: if id.contains("haiku") { vec![] } else { CLAUDE_EFFORTS.iter().map(|e| (*e).to_string()).collect() },
        })
        .collect()
}

pub async fn read_agent_catalog(resolve: &Resolve, exec: &dyn Exec) -> AgentCatalog {
    let claude = resolve("claude").map(|p| p.to_string_lossy().into_owned());
    let agy = resolve("agy").map(|p| p.to_string_lossy().into_owned());

    let claude_entry = async {
        let Some(f) = claude.as_deref() else {
            return AgentCatalogEntry { kind: "claude-code", installed: false, signed_in: None, plan: None, models: vec![], source: "none", note: None };
        };
        let r = exec.exec(f, &["auth", "status", "--json"], Duration::from_secs(10), 64 * 1024).await.ok();
        let stdout = r.as_ref().map(|r| r.stdout.as_str()).unwrap_or("");
        let signed_in = r.as_ref().and_then(|r| crate::tools::claude_signed_in(r.code, &r.stdout));
        let plan = claude_plan(stdout);
        let method = claude_auth_method(stdout);
        let note = match (&plan, method.as_deref()) {
            (_, Some(m)) if m != "claude.ai" => Some("Signed in with an API key: every model the key's organisation allows can run, billed to that key.".to_string()),
            (Some(_), _) => Some("Claude Code has no command that lists models, so this is Orbyte's list. If your plan doesn't include a model, Claude Code says so when the run starts.".to_string()),
            (None, _) => None,
        };
        AgentCatalogEntry { kind: "claude-code", installed: true, signed_in, plan, models: claude_models(), source: "built-in", note }
    };

    let agy_entry = async {
        let Some(f) = agy.as_deref() else {
            return AgentCatalogEntry { kind: "agent-cli", installed: false, signed_in: None, plan: None, models: vec![], source: "none", note: None };
        };
        match exec.exec(f, &["models"], Duration::from_secs(30), 64 * 1024).await {
            Ok(r) if r.code == Some(0) && !r.timed_out => {
                let models = parse_agy_models(&r.stdout);
                let source = if models.is_empty() { "none" } else { "cli" };
                let note = models.is_empty().then(|| "agy models listed nothing for this account.".to_string());
                AgentCatalogEntry { kind: "agent-cli", installed: true, signed_in: Some(true), plan: None, models, source, note }
            }
            Ok(r) => {
                let text = format!("{} {}", r.stderr, r.stdout);
                let signed_in = crate::tools::agy_signed_in(r.code, &text.chars().take(4000).collect::<String>());
                let note = if r.timed_out { "agy models took too long." } else { "agy models did not finish." };
                AgentCatalogEntry { kind: "agent-cli", installed: true, signed_in, plan: None, models: vec![], source: "none", note: Some(note.into()) }
            }
            Err(_) => AgentCatalogEntry { kind: "agent-cli", installed: true, signed_in: None, plan: None, models: vec![], source: "none", note: Some("agy could not be started.".into()) },
        }
    };

    let (c, a) = tokio::join!(claude_entry, agy_entry);
    AgentCatalog { agents: vec![c, a] }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::ExecOut;
    use std::path::PathBuf;
    use std::sync::Arc;

    #[test]
    fn agy_effort_variants_fold_into_one_model() {
        let out = "Fetching available models...\ngemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\ngemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)\ngemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)\ngemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n";
        let m = parse_agy_models(out);
        assert_eq!(m.len(), 1);
        assert_eq!(m[0].id, "gemini-4-hydrogen");
        assert_eq!(m[0].label, "Gemini 4 Hydrogen");
        assert_eq!(m[0].efforts, vec!["low", "medium", "high", "xhigh"]);
    }

    #[test]
    fn agy_other_plans_list_their_own_models() {
        let out = "gemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-neon-low\tGemini 4 Neon (Low)\ngemini-4-carbon\tGemini 4 Carbon\nbad slug\tx\n../etc\ty\n";
        let m = parse_agy_models(out);
        assert_eq!(m.iter().map(|x| x.id.as_str()).collect::<Vec<_>>(), vec!["gemini-4-neon", "gemini-4-carbon"]);
        assert_eq!(m[0].efforts, vec!["low", "high"]);
        assert!(m[1].efforts.is_empty());
    }

    #[test]
    fn claude_plan_comes_from_auth_status() {
        assert_eq!(claude_plan(r#"{"loggedIn":true,"subscriptionType":"Max","planTier":"max"}"#).as_deref(), Some("max"));
        assert_eq!(claude_plan(r#"{"loggedIn":true,"planTier":"pro"}"#).as_deref(), Some("pro"));
        assert_eq!(claude_plan(r#"{"loggedIn":true}"#), None);
        assert_eq!(claude_plan("not json"), None);
        assert_eq!(claude_plan(r#"{"subscriptionType":"<script>"}"#), None);
    }

    struct Fake;
    #[async_trait::async_trait]
    impl Exec for Fake {
        async fn exec(&self, file: &str, args: &[&str], _t: Duration, _m: usize) -> Result<ExecOut, String> {
            let stdout = match (file, args) {
                ("C:/claude.exe", ["auth", "status", "--json"]) => r#"{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"pro"}"#,
                ("C:/agy.exe", ["models"]) => "gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\ngemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\n",
                _ => return Err(format!("unexpected {file} {args:?}")),
            };
            Ok(ExecOut { code: Some(0), stdout: stdout.into(), ..Default::default() })
        }
    }

    #[tokio::test]
    async fn catalog_reads_both_clis() {
        let resolve: Resolve = Arc::new(|n: &str| Some(PathBuf::from(format!("C:/{n}.exe"))));
        let c = read_agent_catalog(&resolve, &Fake).await;
        assert_eq!(c.agents[0].kind, "claude-code");
        assert_eq!(c.agents[0].plan.as_deref(), Some("pro"));
        assert_eq!(c.agents[0].source, "built-in");
        assert!(c.agents[0].models.iter().any(|m| m.id == "claude-sonnet-5-5"));
        assert_eq!(c.agents[1].source, "cli");
        assert_eq!(c.agents[1].models[0].efforts, vec!["low", "high"]);
    }

    #[tokio::test]
    async fn missing_clis_are_reported_not_invented() {
        let resolve: Resolve = Arc::new(|_: &str| None);
        let c = read_agent_catalog(&resolve, &Fake).await;
        assert!(c.agents.iter().all(|a| !a.installed && a.models.is_empty() && a.source == "none"));
    }
}
