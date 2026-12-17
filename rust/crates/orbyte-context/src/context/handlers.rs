//! IPC handlers for project memory. The renderer names a file from a fixed list; it never supplies a path.
use super::hooks::{HookManager, HookStatus};
use super::injection::{ContextInjection, DIGEST_BUDGET, DIGEST_BUDGET_ANTIGRAVITY};
use super::{draft::DRAFT_PROMPT, ContextProposal, ContextService, ProposeReq, MAX_CONTENT_BYTES};
use crate::ws::Workspace;
use crate::{char_len, claude_home, validation};
use orbyte_core::{AppError, AppResult, CancellationToken, Ctx, Empty, ErrorCode, ModelRequest, Perm, Router, Services};
use parking_lot::Mutex;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::json;
use std::sync::Arc;

/// The shared service (one per app, like the TS one), created on first use.
pub fn service(services: &Services) -> AppResult<Arc<ContextService>> {
    if services.safe_mode() {
        return Err(AppError::new(ErrorCode::SafeMode, "Project memory is unavailable while the database is read-only"));
    }
    let slot = services.singleton("context:service", || Mutex::new(None::<Arc<ContextService>>));
    let mut g = slot.lock();
    if let Some(s) = g.as_ref() {
        return Ok(s.clone());
    }
    let s = Arc::new(ContextService::new(crate::db(services)?, services.user_data.join("trash"), None).with_os_trash());
    *g = Some(s.clone());
    Ok(s)
}

/// Approved project memory for a folder, as a run would get it. Empty (never an error) when memory is off or unavailable.
pub fn injection_for(services: &Services, root: &std::path::Path, budget: Option<usize>) -> ContextInjection {
    let empty = ContextInjection { text: String::new(), parts: vec![], dropped: vec![], flags: vec![], blocked: None, handoff_from: None, budget: budget.unwrap_or(DIGEST_BUDGET) };
    let (Ok(svc), Ok(ws)) = (service(services), Workspace::open(root)) else { return empty };
    svc.build_injection(&ws, budget, None)
}

fn ws(ctx: &Ctx) -> AppResult<Workspace> {
    Workspace::open(&ctx.root()?)
}

/// `z.literal(true)`.
#[derive(Debug, Clone, Copy)]
pub struct True;
impl<'de> Deserialize<'de> for True {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        if bool::deserialize(d)? {
            Ok(True)
        } else {
            Err(serde::de::Error::custom("expected true"))
        }
    }
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq)]
pub enum FileName {
    #[serde(rename = "PROJECT.md")]
    Project,
    #[serde(rename = "DECISIONS.md")]
    Decisions,
    #[serde(rename = "STATE.md")]
    State,
}
impl FileName {
    fn as_str(self) -> &'static str {
        match self {
            FileName::Project => "PROJECT.md",
            FileName::Decisions => "DECISIONS.md",
            FileName::State => "STATE.md",
        }
    }
}

fn hex64(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn check_sha(s: &Option<String>, field: &str) -> AppResult<()> {
    match s {
        Some(x) if !hex64(x) => Err(validation(format!("Invalid request at {field}: invalid sha256"))),
        _ => Ok(()),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct FileReq {
    file: FileName,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct PreviewReq {
    #[serde(default)]
    provider_kind: Option<String>,
}
#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct InitReq {
    #[serde(default)]
    seed_from_existing: Option<bool>,
    #[serde(default)]
    refresh_from_existing: Option<bool>,
}
#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum UserSource {
    User,
    External,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ProposeIn {
    file: FileName,
    content: String,
    base_sha: Option<String>,
    source: UserSource,
}
#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Decision {
    Approve,
    Reject,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct DecideIn {
    proposal_id: String,
    decision: Decision,
    #[serde(default)]
    edited_content: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RestoreIn {
    file: FileName,
    sha256: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ConfirmIn {
    #[allow(dead_code)]
    confirm: True,
}
#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Target {
    Agents,
    Claude,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ApplyIn {
    target: Target,
    before_sha: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct DraftInfoIn {
    provider_id: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct DraftRunIn {
    provider_id: String,
    #[allow(dead_code)]
    confirm: True,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct HookInstallIn {
    before_sha: Option<String>,
    #[allow(dead_code)]
    confirm: True,
}

#[derive(Serialize)]
struct Proposals {
    proposals: Vec<ContextProposal>,
}
#[derive(Serialize)]
struct Inbox {
    proposal: Option<ContextProposal>,
}

fn hooks(services: &Services) -> HookManager {
    HookManager { settings_path: claude_home(services).join("settings.json"), data_dir: services.user_data.join("hooks") }
}

fn content_cap(s: &str, field: &str) -> AppResult<()> {
    if char_len(s) > MAX_CONTENT_BYTES {
        return Err(validation(format!("Invalid request at {field}: too long")));
    }
    Ok(())
}

pub fn register(r: &mut Router) {
    r.add("context:status", Perm::Read, |ctx: Ctx, _: Empty| async move {
        if ctx.services.safe_mode() {
            return Ok(json!({ "mode": "none", "projectId": null, "message": "Project memory is unavailable in safe mode.", "files": [], "pending": 0 }));
        }
        let w = ws(&ctx)?;
        serde_json::to_value(service(&ctx.services)?.status(&w)?).map_err(AppError::internal)
    });
    r.add("context:read", Perm::Read, |ctx: Ctx, req: FileReq| async move { service(&ctx.services)?.read(&ws(&ctx)?, req.file.as_str()) });
    r.add("context:proposals", Perm::Read, |ctx: Ctx, _: Empty| async move { Ok(Proposals { proposals: service(&ctx.services)?.proposals(&ws(&ctx)?)? }) });
    r.add("context:history", Perm::Read, |ctx: Ctx, req: FileReq| async move { Ok(json!({ "entries": service(&ctx.services)?.history(&ws(&ctx)?, req.file.as_str())? })) });
    r.add("context:preview", Perm::Read, |ctx: Ctx, req: PreviewReq| async move {
        if req.provider_kind.as_ref().is_some_and(|k| char_len(k) > 40) {
            return Err(validation("Invalid request at providerKind: too long"));
        }
        let budget = if req.provider_kind.as_deref() == Some("agent-cli") { DIGEST_BUDGET_ANTIGRAVITY } else { DIGEST_BUDGET };
        let w = ws(&ctx)?;
        if ctx.services.safe_mode() {
            return Ok(ContextInjection { text: String::new(), parts: vec![], dropped: vec![], flags: vec![], blocked: None, handoff_from: None, budget });
        }
        Ok(service(&ctx.services)?.build_injection(&w, Some(budget), None))
    });
    r.add("context:init", Perm::Write, |ctx: Ctx, req: InitReq| async move {
        let (_, proposals) = service(&ctx.services)?.init(&ws(&ctx)?, req.seed_from_existing.unwrap_or(false), req.refresh_from_existing.unwrap_or(false))?;
        Ok(Proposals { proposals })
    });
    r.add("context:propose", Perm::Write, |ctx: Ctx, req: ProposeIn| async move {
        content_cap(&req.content, "content")?;
        check_sha(&req.base_sha, "baseSha")?;
        let source = if req.source == UserSource::User { "user" } else { "external" };
        service(&ctx.services)?.propose(&ws(&ctx)?, ProposeReq { file: req.file.as_str(), content: &req.content, base_sha: req.base_sha.as_deref(), source, task_id: None })
    });
    r.add("context:decide", Perm::Write, |ctx: Ctx, req: DecideIn| async move {
        if req.proposal_id.is_empty() || char_len(&req.proposal_id) > 100 {
            return Err(validation("Invalid request at proposalId"));
        }
        if let Some(e) = &req.edited_content {
            content_cap(e, "editedContent")?;
        }
        service(&ctx.services)?.decide(&ws(&ctx)?, &req.proposal_id, req.decision == Decision::Approve, req.edited_content.as_deref())
    });
    r.add("context:restore", Perm::Write, |ctx: Ctx, req: RestoreIn| async move {
        check_sha(&Some(req.sha256.clone()), "sha256")?;
        service(&ctx.services)?.restore(&ws(&ctx)?, req.file.as_str(), &req.sha256)
    });
    r.add("context:disable", Perm::Write, |ctx: Ctx, _: Empty| async move {
        service(&ctx.services)?.disable(&ws(&ctx)?)?;
        Ok(json!({ "ok": true }))
    });
    r.add("context:delete", Perm::Write, |ctx: Ctx, _: ConfirmIn| async move {
        service(&ctx.services)?.remove(&ws(&ctx)?)?;
        Ok(json!({ "ok": true }))
    });
    r.add("context:projectionPlan", Perm::Read, |ctx: Ctx, _: Empty| async move { service(&ctx.services)?.projection_plan(&ws(&ctx)?) });
    r.add("context:projectionApply", Perm::Write, |ctx: Ctx, req: ApplyIn| async move {
        check_sha(&req.before_sha, "beforeSha")?;
        let target = match req.target {
            Target::Agents => "agents",
            Target::Claude => "claude",
        };
        service(&ctx.services)?.projection_apply(&ws(&ctx)?, target, req.before_sha.as_deref())
    });
    r.add("context:projectionRemove", Perm::Write, |ctx: Ctx, _: Empty| async move { service(&ctx.services)?.projection_remove(&ws(&ctx)?) });
    r.add("context:inboxIngest", Perm::Write, |ctx: Ctx, _: Empty| async move { Ok(Inbox { proposal: service(&ctx.services)?.inbox_ingest(&ws(&ctx)?)? }) });
    // Other tools' instruction files (AGENTS.md, CLAUDE.md, GEMINI.md, Copilot, Cursor, Windsurf) into PROJECT.md, as one proposal.
    r.add("context:importOthers", Perm::Write, |ctx: Ctx, _: Empty| async move {
        let (proposal, sources) = service(&ctx.services)?.import_others(&ws(&ctx)?)?;
        Ok(json!({ "proposal": proposal, "sources": sources }))
    });
    r.add("context:outside", Perm::Read, |ctx: Ctx, _: Empty| async move { service(&ctx.services)?.outside(&ws(&ctx)?) });
    r.add("context:draftInfo", Perm::Read, |ctx: Ctx, req: DraftInfoIn| async move {
        if req.provider_id.is_empty() {
            return Err(validation("Invalid request at providerId"));
        }
        let p = crate::provider(&ctx.services, &req.provider_id).ok_or_else(|| AppError::new(ErrorCode::ProviderNotFound, "That provider no longer exists"))?;
        let note = format!("This runs one turn on {} ({}). The reply becomes a proposal you review; nothing is applied.", p.label, p.billing);
        Ok(json!({ "label": p.label, "billing": p.billing, "kind": p.kind, "note": note }))
    });
    r.add("context:draftRun", Perm::Write, |ctx: Ctx, req: DraftRunIn| async move {
        if req.provider_id.is_empty() {
            return Err(validation("Invalid request at providerId"));
        }
        let p = crate::provider(&ctx.services, &req.provider_id).ok_or_else(|| AppError::new(ErrorCode::ProviderNotFound, "That provider no longer exists"))?;
        if p.kind != "claude-code" && p.kind != "agent-cli" {
            return Err(validation("Drafting needs a signed-in CLI provider"));
        }
        let w = ws(&ctx)?;
        let svc = service(&ctx.services)?;
        let reply = ctx
            .services
            .models()
            .complete(ModelRequest { provider: Some(p.id), prompt: DRAFT_PROMPT.into(), cwd: Some(w.root.clone()), isolated: false, model: None }, CancellationToken::new())
            .await?;
        if reply.trim().is_empty() {
            return Err(validation("The model returned no reply to draft from"));
        }
        Ok(Inbox { proposal: Some(svc.draft_from_reply(&w, &reply)?) })
    });
    r.add("context:hooksStatus", Perm::Read, |ctx: Ctx, _: Empty| async move { hooks(&ctx.services).status() });
    r.add("context:hooksInstall", Perm::Write, |ctx: Ctx, req: HookInstallIn| async move {
        check_sha(&req.before_sha, "beforeSha")?;
        let st: HookStatus = hooks(&ctx.services).install(req.before_sha.as_deref())?;
        Ok(st)
    });
    r.add("context:hooksUninstall", Perm::Write, |ctx: Ctx, _: Empty| async move { Ok(json!({ "restored": hooks(&ctx.services).uninstall()? })) });
}

