//! `skills:*` channels: installed Agent Skills (from GitHub, pinned and inspected), the skills Claude Code loads by
//! itself, and the Claude pane (agents, commands, rules, settings, plugin toggles).
pub mod archive;
pub mod claude_config;
pub mod discover;
pub mod inspect;
pub mod installer;

use crate::{claude_home, confirm, validation};
use claude_config::{Files, TogglesChange};
use discover::DiscoverRoots;
use installer::{real_fetch, valid_skill_name, Skills};
use orbyte_core::{AppError, AppResult, Ctx, Empty, Perm, Router, Services};
use serde::Deserialize;
use serde_json::{Map, Value};
use std::path::PathBuf;
use std::sync::Arc;

/// The installer (one per app).
pub fn skills(services: &Services) -> Arc<Skills> {
    let dir = services.user_data.join("skills");
    services.singleton("skills:installer", move || Skills::new(dir, real_fetch()))
}

/// Replaces the installer (tests: a fake GitHub).
pub fn set_skills(services: &Services, s: Skills) -> Arc<Skills> {
    let slot = services.singleton("skills:override", || parking_lot::RwLock::new(None::<Arc<Skills>>));
    let a = Arc::new(s);
    *slot.write() = Some(a.clone());
    a
}

fn installer(services: &Services) -> Arc<Skills> {
    if let Some(s) = services.singleton("skills:override", || parking_lot::RwLock::new(None::<Arc<Skills>>)).read().clone() {
        return s;
    }
    skills(services)
}

/// Notes from enabled skills (machine and the given folder's project skills) that match a prompt.
pub fn context_for_root(services: &Services, root: Option<&std::path::Path>, prompt: &str) -> (Vec<String>, Vec<String>) {
    installer(services).context(prompt, root)
}

/// Notes from enabled skills that match a prompt (for the chat runner).
pub fn context_for(services: &Services, project_id: &str, prompt: &str) -> (Vec<String>, Vec<String>) {
    installer(services).context(prompt, services.root(project_id).as_deref())
}

fn root(ctx: &Ctx) -> Option<PathBuf> {
    ctx.services.root(&ctx.project_id)
}

fn roots(ctx: &Ctx) -> DiscoverRoots {
    DiscoverRoots { claude_home: claude_home(&ctx.services), project_root: root(ctx) }
}

fn files(services: &Services) -> Arc<Files> {
    services.singleton("skills:config-files", Files::default)
}

#[derive(Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Scope {
    Project,
    Machine,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct IdReq {
    id: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WriteReq {
    id: String,
    text: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Place {
    User,
    Project,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CopyReq {
    id: String,
    to: Place,
}
#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum NewKind {
    Agent,
    Command,
    Skill,
    Rule,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CreateReq {
    kind: NewKind,
    scope: Place,
    name: String,
}
#[derive(Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
enum OnOff {
    On,
    Off,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TogglesReq {
    #[serde(default)]
    plugins: Option<Map<String, Value>>,
    #[serde(default)]
    skills: Option<Map<String, Value>>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct InspectReq {
    source: String,
    scope: Scope,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct InstallReq {
    token: String,
    name: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RefReq {
    scope: Scope,
    name: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EnableReq {
    scope: Scope,
    name: String,
    enabled: bool,
}

fn id_ok(id: &str) -> AppResult<()> {
    if id.is_empty() || id.chars().count() > 300 {
        return Err(validation("Invalid request at id"));
    }
    Ok(())
}
fn name_ok(n: &str) -> AppResult<()> {
    if !valid_skill_name(n) {
        return Err(validation("Invalid request at name"));
    }
    Ok(())
}

fn parse_toggles(req: TogglesReq) -> AppResult<TogglesChange> {
    let plugin_re = regex::Regex::new(r"^[A-Za-z0-9._-]{1,100}@[A-Za-z0-9._-]{1,100}$").unwrap();
    let key_re = regex::Regex::new(r"^[A-Za-z0-9._:-]{1,200}$").unwrap();
    let mut c = TogglesChange::default();
    for (k, v) in req.plugins.unwrap_or_default() {
        let Value::Bool(b) = v else { return Err(validation("Invalid request at plugins")) };
        if !plugin_re.is_match(&k) {
            return Err(validation("Invalid request at plugins"));
        }
        c.plugins.push((k, b));
    }
    for (k, v) in req.skills.unwrap_or_default() {
        let on: OnOff = serde_json::from_value(v).map_err(|_| validation("Invalid request at skills"))?;
        if !key_re.is_match(&k) {
            return Err(validation("Invalid request at skills"));
        }
        c.skills.push((k, on == OnOff::On));
    }
    if c.plugins.len() + c.skills.len() > 600 {
        return Err(validation("Too many changes at once"));
    }
    Ok(c)
}

const fn verb(action: &str) -> &'static str {
    match action.as_bytes() {
        b"install" => "Install",
        b"update" => "Update",
        b"enable" => "Enable",
        b"rollback" => "Roll back",
        _ => "Uninstall",
    }
}

/// The native confirmation for an installer action.
fn skill_confirm(ctx: Ctx) -> impl Fn(&'static str, String) -> futures::future::BoxFuture<'static, bool> + Send + Sync {
    move |action, detail| {
        let ctx = ctx.clone();
        Box::pin(async move {
            let v = verb(action);
            let detail = format!("{detail}\n\nSkill content comes from the internet and is untrusted. Orbyte never runs it and it grants no permissions.");
            confirm(&ctx, if action == "uninstall" { "warning" } else { "question" }, &format!("{v} this skill?"), &detail, v).await
        })
    }
}

pub fn register(r: &mut Router) {
    r.add("skills:list", Perm::Read, |ctx: Ctx, _: Empty| async move { Ok(installer(&ctx.services).list(root(&ctx).as_deref())) });
    r.add("skills:discover", Perm::Read, |ctx: Ctx, _: Empty| async move { Ok(discover::discover_skills(&roots(&ctx))) });
    r.add("skills:config", Perm::Read, |ctx: Ctx, _: Empty| async move { Ok(claude_config::discover_claude_config(&roots(&ctx), &files(&ctx.services))) });
    r.add("skills:readConfig", Perm::Read, |ctx: Ctx, req: IdReq| async move {
        id_ok(&req.id)?;
        claude_config::read_claude_item(&files(&ctx.services), &req.id)
    });
    r.add("skills:writeConfig", Perm::Write, |ctx: Ctx, req: WriteReq| async move {
        id_ok(&req.id)?;
        if req.text.chars().count() > 64 * 1024 {
            return Err(validation("Invalid request at text"));
        }
        claude_config::write_claude_item(&files(&ctx.services), &req.id, &req.text)
    });
    r.add("skills:copyConfig", Perm::Write, |ctx: Ctx, req: CopyReq| async move {
        id_ok(&req.id)?;
        let to = match req.to {
            Place::User => "user",
            Place::Project => "project",
        };
        claude_config::copy_claude_item(&roots(&ctx), &files(&ctx.services), &req.id, to)
    });
    r.add("skills:createConfig", Perm::Write, |ctx: Ctx, req: CreateReq| async move {
        let kind = match req.kind {
            NewKind::Agent => "agent",
            NewKind::Command => "command",
            NewKind::Skill => "skill",
            NewKind::Rule => "rule",
        };
        let scope = match req.scope {
            Place::User => "user",
            Place::Project => "project",
        };
        claude_config::create_claude_item(&roots(&ctx), &files(&ctx.services), kind, scope, &req.name)
    });
    r.add("skills:toggles", Perm::Read, |ctx: Ctx, _: Empty| async move { Ok(claude_config::read_claude_toggles(&claude_home(&ctx.services))) });
    r.add("skills:setToggles", Perm::Write, |ctx: Ctx, req: TogglesReq| async move {
        let change = parse_toggles(req)?;
        let home = claude_home(&ctx.services);
        let c2 = ctx.clone();
        claude_config::set_claude_toggles(&home, &change, move |detail| async move {
            let d = crate::clip_chars(&detail, 1500);
            confirm(&c2, "question", "Change which Claude Code plugins and skills load?", &d, "Save to settings.json").await
        })
        .await
    });
    r.add("skills:inspect", Perm::Write, |ctx: Ctx, req: InspectReq| async move {
        let source = req.source.trim().to_string();
        let n = source.chars().count();
        if !(3..=300).contains(&n) {
            return Err(validation("Invalid request at source"));
        }
        let s = installer(&ctx.services);
        let root = root(&ctx);
        tokio::task::spawn_blocking(move || {
            let _g = s.exclusive()?;
            s.inspect(&source, req.scope == Scope::Project, root.as_deref())
        })
        .await
        .map_err(AppError::internal)?
    });
    r.add("skills:install", Perm::Write, |ctx: Ctx, req: InstallReq| async move {
        if !crate::context::is_uuid(&req.token) {
            return Err(validation("Invalid request at token"));
        }
        name_ok(&req.name)?;
        let s = installer(&ctx.services);
        let _g = s.exclusive()?;
        s.install(&req.token, &req.name, root(&ctx).as_deref(), &skill_confirm(ctx.clone())).await
    });
    r.add("skills:setEnabled", Perm::Write, |ctx: Ctx, req: EnableReq| async move {
        name_ok(&req.name)?;
        let s = installer(&ctx.services);
        let _g = s.exclusive()?;
        s.set_enabled(req.scope == Scope::Project, root(&ctx).as_deref(), &req.name, req.enabled, &skill_confirm(ctx.clone())).await
    });
    r.add("skills:rollback", Perm::Write, |ctx: Ctx, req: RefReq| async move {
        name_ok(&req.name)?;
        let s = installer(&ctx.services);
        let _g = s.exclusive()?;
        s.rollback(req.scope == Scope::Project, root(&ctx).as_deref(), &req.name, &skill_confirm(ctx.clone())).await
    });
    r.add("skills:uninstall", Perm::Write, |ctx: Ctx, req: RefReq| async move {
        name_ok(&req.name)?;
        let s = installer(&ctx.services);
        let _g = s.exclusive()?;
        s.uninstall(req.scope == Scope::Project, root(&ctx).as_deref(), &req.name, &skill_confirm(ctx.clone())).await
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::*;
    use serde_json::json;

    #[tokio::test]
    async fn handlers_list_discover_and_confirm_through_the_shell() {
        let r = router();
        let s = Services::for_tests();
        let home = tempdir();
        crate::set_claude_home(&s, Some(home.path().to_path_buf()));
        let v = r.dispatch(&s, "skills:list", true, Value::Null).await;
        assert_eq!(v, json!({ "ok": true, "data": { "projectAvailable": false, "skills": [] } }));
        assert_eq!(r.dispatch(&s, "skills:discover", true, Value::Null).await["data"]["skills"], json!([]));
        assert_eq!(r.dispatch(&s, "skills:install", true, json!({ "token": "x", "name": "pdf" })).await["code"], "VALIDATION");
        assert_eq!(r.dispatch(&s, "skills:inspect", true, json!({ "source": "ab", "scope": "machine" })).await["code"], "VALIDATION");
        assert_eq!(r.dispatch(&s, "skills:setToggles", true, json!({ "plugins": { "bad": true } })).await["code"], "VALIDATION");

        std::fs::create_dir_all(home.path().join("plugins")).unwrap();
        std::fs::write(home.path().join("plugins/installed_plugins.json"), r#"{"plugins":{"t@m":{}}}"#).unwrap();
        let shell = YesShell::new(false);
        s.set_shell(shell.clone());
        let v = r.dispatch(&s, "skills:setToggles", true, json!({ "plugins": { "t@m": true } })).await;
        assert_eq!(v["data"]["saved"], false);
        assert_eq!(shell.asked.lock()[0]["buttons"][0], "Save to settings.json");
        s.set_shell(YesShell::new(true));
        let v = r.dispatch(&s, "skills:setToggles", true, json!({ "plugins": { "t@m": true }, "skills": { "x": "off" } })).await;
        assert_eq!(v["data"]["saved"], true, "{v}");
        assert_eq!(v["data"]["skillOverrides"], json!({ "x": "off" }));

        let v = r.dispatch(&s, "skills:createConfig", true, json!({ "kind": "agent", "scope": "user", "name": "helper" })).await;
        let id = v["data"]["items"].as_array().unwrap().iter().find(|i| i["kind"] == "agent").unwrap()["id"].clone();
        let t = r.dispatch(&s, "skills:readConfig", true, json!({ "id": id })).await;
        assert!(t["data"]["text"].as_str().unwrap().contains("name: helper"));
    }
}
