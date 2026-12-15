//! Provider registry (Phase 3). Persists providers in the `providers` table; every capability starts `unknown` and
//! only changes with evidence.
use super::schema::*;
use crate::db::{sql_err, Db};
use crate::util::{new_id, now_ms};
use orbyte_core::{AppError, AppResult, ErrorCode};
use rusqlite::{params, OptionalExtension, Row};

/// The docs do not say how a client-passed token is attributed, so the notice states only what is documented.
pub fn quota_notice(kind: ProviderKind, has_token: bool, target: &str) -> Option<String> {
    match kind {
        ProviderKind::AgentCli => Some(match parse_agent_cli_target(target).map(|t| t.mode) {
            Ok(AgentCliMode::Login) => "Antigravity CLI, signed-in mode: runs use your Google plan's quota through the `agy` CLI. Google's terms say wrapping `agy` in third-party apps is not supported on consumer plans and may lead to account suspension. You acknowledged this risk when adding the provider.".into(),
            Ok(AgentCliMode::ApiKey) => "Antigravity CLI with a Gemini API key: runs are billed or limited by that key. The CLI also needs modelProvider \"gemini\" in its own settings.".into(),
            Ok(AgentCliMode::Adc) => "Antigravity CLI with Google Cloud credentials: runs are billed to the Cloud project that credentials point at.".into(),
            Err(_) => "Antigravity CLI: the target could not be read, so the quota source is unknown.".into(),
        }),
        ProviderKind::ClaudeCode => Some("Claude CLI: runs use the plan or key the `claude` CLI is signed in with. Using a claude.ai plan through a third-party app is a grey area in Anthropic's terms (an API key is the documented path). The CLI also runs your own Claude settings and hooks. You acknowledged this when adding the provider.".into()),
        ProviderKind::GradioZerogpu => Some(if has_token {
            "ZeroGPU: calls made with your Hugging Face token may use your daily GPU quota (documented tiers: 2 min unauthenticated, 5 min free, 40 min PRO). How a client-passed token is counted is not documented.".into()
        } else {
            "ZeroGPU: unauthenticated calls get the smallest daily quota (documented: 2 minutes) at low priority.".into()
        }),
        _ => None,
    }
}

const NEED: &str = "Providers cannot be changed in safe mode";

fn to_provider(r: &Row) -> rusqlite::Result<Option<Provider>> {
    let kind: String = r.get("kind")?;
    let Some(kind) = ProviderKind::parse(&kind) else { return Ok(None) };
    let secret: Option<String> = r.get("secret_ref_id")?;
    let target: String = r.get("target")?;
    let billing: String = r.get("billing")?;
    let privacy: String = r.get("privacy")?;
    let latency: Option<i64> = r.get("latency_ms")?;
    let caps: String = r.get("capabilities_json")?;
    Ok(Some(Provider {
        id: r.get("id")?,
        label: r.get("label")?,
        kind,
        quota_notice: quota_notice(kind, secret.is_some(), &target),
        target,
        secret_ref_id: secret,
        billing: serde_json::from_value(serde_json::Value::String(billing)).unwrap_or_default(),
        privacy: serde_json::from_value(serde_json::Value::String(privacy)).unwrap_or_default(),
        latency_ms: match latency {
            Some(v) if v > 0 => Latency::Ms(v as u64),
            _ => Latency::default(),
        },
        enabled: r.get::<_, i64>("enabled")? == 1,
        capabilities: Capabilities::parse_stored(&caps),
        created_at: r.get("created_at")?,
    }))
}

pub struct ProviderRegistry<'a> {
    pub db: &'a Db,
    /// Whether a secret reference exists (the secrets crate's `list`); `None` = unknown, accepted.
    pub has_secret: &'a dyn Fn(&str) -> bool,
}

impl ProviderRegistry<'_> {
    pub fn list(&self) -> Vec<Provider> {
        self.db
            .try_with(|c| -> Vec<Provider> {
                let Ok(mut st) = c.prepare("SELECT * FROM providers ORDER BY created_at, id") else { return vec![] };
                let rows = st.query_map([], to_provider);
                match rows {
                    Ok(it) => it.filter_map(|r| r.ok().flatten()).collect(),
                    Err(_) => vec![],
                }
            })
            .unwrap_or_default()
    }

    pub fn get(&self, id: &str) -> AppResult<Provider> {
        let found = self
            .db
            .try_with(|c| c.query_row("SELECT * FROM providers WHERE id = ?", [id], to_provider).optional().ok().flatten().flatten())
            .flatten();
        found.ok_or_else(|| AppError::new(ErrorCode::ProviderNotFound, "Provider not found"))
    }

    pub fn add(&self, input: ProviderInput) -> AppResult<Provider> {
        let input = input.validate()?;
        if let Some(s) = &input.secret_ref_id {
            if !(self.has_secret)(s) {
                return Err(AppError::not_found("Secret reference not found"));
            }
        }
        // Stored normalised (defaults applied) so a later read never depends on schema defaults.
        let target = match input.kind {
            ProviderKind::AgentCli => serde_json::to_string(&parse_agent_cli_target(&input.target).map_err(AppError::validation)?).map_err(AppError::internal)?,
            ProviderKind::ClaudeCode => serde_json::to_string(&parse_claude_code_target(&input.target).map_err(AppError::validation)?).map_err(AppError::internal)?,
            _ => input.target.clone(),
        };
        let id = new_id();
        let caps = serde_json::to_string(&Capabilities::unknown()).map_err(AppError::internal)?;
        let latency: Option<i64> = match input.latency_ms {
            Latency::Ms(v) => Some(v as i64),
            Latency::Unknown(_) => None,
        };
        self.db.with(NEED, |c| {
            c.execute(
                "INSERT INTO providers (id, label, kind, target, secret_ref_id, billing, privacy, latency_ms, enabled, capabilities_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)",
                params![id, input.label, input.kind.as_str(), target, input.secret_ref_id, input.billing.as_str(), input.privacy.as_str(), latency, caps, now_ms()],
            )
            .map_err(sql_err)
        })?;
        self.get(&id)
    }

    pub fn remove(&self, id: &str) -> AppResult<bool> {
        self.db.with(NEED, |c| c.execute("DELETE FROM providers WHERE id = ?", [id]).map(|n| n > 0).map_err(sql_err))
    }

    pub fn set_enabled(&self, id: &str, enabled: bool) -> AppResult<Provider> {
        self.get(id)?;
        self.db.with(NEED, |c| c.execute("UPDATE providers SET enabled = ? WHERE id = ?", params![if enabled { 1 } else { 0 }, id]).map_err(sql_err))?;
        self.get(id)
    }

    /// Records a verified capability. `unknown` evidence is how a capability is reset.
    pub fn record_capability(&self, id: &str, key: &str, state: CapState, evidence: &str) -> AppResult<Provider> {
        let p = self.get(id)?;
        let mut caps = p.capabilities.clone();
        caps.set(key, Evidence { state, evidence: crate::util::take(evidence, 500), verified_at: if state == CapState::Unknown { None } else { Some(now_ms()) } });
        let json = serde_json::to_string(&caps).map_err(AppError::internal)?;
        self.db.with(NEED, |c| c.execute("UPDATE providers SET capabilities_json = ? WHERE id = ?", params![json, id]).map_err(sql_err))?;
        self.get(id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn registry_db() -> (tempfile::TempDir, Db) {
        let dir = tempfile::tempdir().unwrap();
        crate::db::create_test_db(dir.path());
        let db = Db::new(dir.path().join(crate::db::DB_FILE), false);
        (dir, db)
    }

    #[test]
    fn add_list_enable_remove_and_capabilities() {
        let (_d, db) = registry_db();
        let yes = |_: &str| true;
        let r = ProviderRegistry { db: &db, has_secret: &yes };
        let input: ProviderInput = serde_json::from_value(json!({ "label": "Space", "kind": "gradio-zerogpu", "target": "owner/space", "billing": "quota", "privacy": "hosted-public" })).unwrap();
        let p = r.add(input).unwrap();
        assert!(crate::validate::is_uuid(&p.id));
        assert_eq!(p.capabilities, Capabilities::unknown());
        assert!(p.quota_notice.as_deref().unwrap().contains("unauthenticated"));
        let v = serde_json::to_value(&p).unwrap();
        assert_eq!(v["latencyMs"], "unknown");
        assert_eq!(v["secretRefId"], serde_json::Value::Null);
        assert_eq!(v["capabilities"]["streaming"], json!({ "state": "unknown", "evidence": "Not verified", "verifiedAt": null }));
        assert_eq!(r.list().len(), 1);
        assert!(!r.set_enabled(&p.id, false).unwrap().enabled);
        let p2 = r.record_capability(&p.id, "streaming", CapState::Supported, "saw events").unwrap();
        assert_eq!(p2.capabilities.streaming.state, CapState::Supported);
        assert!(p2.capabilities.streaming.verified_at.is_some());
        let p3 = r.record_capability(&p.id, "streaming", CapState::Unknown, "reset").unwrap();
        assert!(p3.capabilities.streaming.verified_at.is_none());
        assert!(r.remove(&p.id).unwrap());
        assert!(!r.remove(&p.id).unwrap());
        assert_eq!(r.get(&p.id).unwrap_err().code, ErrorCode::ProviderNotFound);
    }

    #[test]
    fn corrupt_capabilities_fall_back_to_unknown_and_targets_are_normalised() {
        let (_d, db) = registry_db();
        let no = |_: &str| false;
        let r = ProviderRegistry { db: &db, has_secret: &no };
        let input: ProviderInput = serde_json::from_value(json!({ "label": "agy", "kind": "agent-cli", "target": r#"{"command":"agy","mode":"api-key"}"#, "secretRefId": "00000000-0000-4000-8000-0000000000aa" })).unwrap();
        assert_eq!(r.add(input).unwrap_err().code, ErrorCode::NotFound);
        let input: ProviderInput = serde_json::from_value(json!({ "label": "agy", "kind": "agent-cli", "target": r#"{"command":"agy","mode":"adc"}"# })).unwrap();
        let p = r.add(input).unwrap();
        assert!(p.target.contains("\"timeoutMs\":300000"));
        db.with("x", |c| c.execute("UPDATE providers SET capabilities_json = '{\"streaming\":{\"state\":\"supported\"}}'", []).map_err(sql_err)).unwrap();
        assert_eq!(r.get(&p.id).unwrap().capabilities, Capabilities::unknown());
    }
}
