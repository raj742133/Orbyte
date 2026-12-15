//! The `github:*` channels (index.ts + workspace-session.ts wiring).
pub mod auth;
pub mod publish;
pub mod pulls;

use crate::git::{self, Git};
use crate::http::http;
use crate::need_root;
use futures::FutureExt;
use once_cell::sync::Lazy;
use orbyte_core::{AppError, AppResult, Ctx, Empty, ErrorCode, Perm, Router, Services};
use publish::{PublishArgs, PublishResult};
use pulls::CreatePullArgs;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::sync::Arc;

/// Only a pull request or issue page on github.com is ever opened in the browser.
pub static GITHUB_ITEM_URL: Lazy<Regex> = Lazy::new(|| Regex::new(r"^https://github\.com/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+/(pull|issues)/\d+$").unwrap());
static CLONE_URL: Lazy<Regex> = Lazy::new(|| Regex::new(r"^https://github\.com/[A-Za-z0-9._-]+/([A-Za-z0-9._-]+?)(?:\.git)?/?$").unwrap());

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ListReq {
    #[serde(default)]
    page: Option<i64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct UrlReq {
    url: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CloneOut {
    ok: bool,
    cancelled: bool,
    path: Option<String>,
}

fn signed_in(s: &Services) -> AppResult<()> {
    if auth::login(s).is_none() {
        return Err(AppError::new(ErrorCode::PermissionDenied, "Sign in to GitHub in Settings first"));
    }
    Ok(())
}

/// The publish / pull-request question. E2E builds (debug only) may answer yes through `ORBYTE_E2E_WORKSPACE`, like TS.
fn github_confirm(s: Arc<Services>) -> impl Fn(String, String) -> futures::future::BoxFuture<'static, bool> + Send + Sync {
    move |message: String, detail: String| {
        let s = s.clone();
        async move {
            if cfg!(debug_assertions) && std::env::var_os("ORBYTE_E2E_WORKSPACE").is_some() {
                return true;
            }
            crate::confirm(&s, "question", "Create and push", &message, &detail).await
        }
        .boxed()
    }
}

fn page_of(q: &ListReq) -> AppResult<u32> {
    match q.page {
        None => Ok(1),
        Some(p) if (1..=50).contains(&p) => Ok(p as u32),
        Some(_) => Err(AppError::validation("Invalid request at page")),
    }
}

pub fn register(r: &mut Router) {
    r.add("github:status", Perm::Read, |ctx: Ctx, _: Empty| async move { Ok(auth::state(&ctx.services)) });
    r.add("github:signIn", Perm::Write, |ctx: Ctx, _: Empty| async move { auth::sign_in(&ctx.services).await });
    r.add("github:cancelSignIn", Perm::Write, |ctx: Ctx, _: Empty| async move { Ok(auth::cancel(&ctx.services)) });
    r.add("github:signOut", Perm::Write, |ctx: Ctx, _: Empty| async move { auth::sign_out(&ctx.services) });
    r.add("github:repos", Perm::Read, |ctx: Ctx, _: Empty| async move {
        if auth::state(&ctx.services).phase != "signedIn" {
            return Err(AppError::new(ErrorCode::PermissionDenied, "Sign in to GitHub in Settings → Accounts to browse your repositories."));
        }
        let t = auth::token(&ctx.services)?;
        pulls::list_repos(&*http(&ctx.services), &t).await
    });
    r.add("github:openUrl", Perm::Write, |ctx: Ctx, q: UrlReq| async move {
        if q.url.encode_utf16().count() > 300 || !GITHUB_ITEM_URL.is_match(&q.url) {
            return Err(AppError::validation("Invalid request at url"));
        }
        ctx.services.shell().open_external(&q.url)?;
        Ok(json!({ "ok": true }))
    });
    r.add("github:clone", Perm::Write, |ctx: Ctx, q: UrlReq| async move {
        let n = q.url.encode_utf16().count();
        if n == 0 || n > 300 {
            return Err(AppError::validation("Invalid request at url"));
        }
        let url = q.url.trim();
        let name = CLONE_URL.captures(url).map(|m| m[1].to_string()).filter(|n| n != "." && n != "..");
        let Some(name) = name else { return Err(AppError::validation("Enter a URL like https://github.com/owner/repo")) };
        let Some(parent) = ctx.services.shell().pick_folder().await else {
            return Ok(CloneOut { ok: true, cancelled: true, path: None });
        };
        let dest = parent.join(&name);
        let token = if auth::state(&ctx.services).phase == "signedIn" { Some(auth::token(&ctx.services)?) } else { None };
        git::clone_repo(url.trim_end_matches('/'), &dest, token.as_deref(), git::git_path()).await?;
        Ok(CloneOut { ok: true, cancelled: false, path: Some(dest.to_string_lossy().into_owned()) })
    });
    r.add("github:publishCheck", Perm::Read, |ctx: Ctx, _: Empty| async move {
        let root = need_root(&ctx)?;
        let folder = root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "project".into());
        let g = Git::with_git(root, git::git_path());
        publish::publish_check(&g, auth::login(&ctx.services), &folder).await
    });
    r.add("github:publish", Perm::Write, |ctx: Ctx, a: PublishArgs| async move {
        a.validate()?;
        let g = Git::with_git(need_root(&ctx)?, git::git_path());
        signed_in(&ctx.services)?;
        let token = auth::token(&ctx.services)?;
        let confirm = github_confirm(ctx.services.clone());
        publish::publish(&g, &*http(&ctx.services), &token, &confirm, &a).await
    });
    r.add("github:pulls", Perm::Read, |ctx: Ctx, q: ListReq| async move {
        let page = page_of(&q)?;
        let g = Git::with_git(need_root(&ctx)?, git::git_path());
        signed_in(&ctx.services)?;
        let t = auth::token(&ctx.services)?;
        pulls::list_pulls(&*http(&ctx.services), &t, &pulls::origin_repo(&g).await?, page).await
    });
    r.add("github:issues", Perm::Read, |ctx: Ctx, q: ListReq| async move {
        let page = page_of(&q)?;
        let g = Git::with_git(need_root(&ctx)?, git::git_path());
        signed_in(&ctx.services)?;
        let t = auth::token(&ctx.services)?;
        pulls::list_issues(&*http(&ctx.services), &t, &pulls::origin_repo(&g).await?, page).await
    });
    r.add("github:createPull", Perm::Write, |ctx: Ctx, a: CreatePullArgs| async move {
        let a = a.validated()?;
        let g = Git::with_git(need_root(&ctx)?, git::git_path());
        signed_in(&ctx.services)?;
        let s = ctx.services.clone();
        let token = move || auth::token(&s);
        let confirm = github_confirm(ctx.services.clone());
        let r: PublishResult = pulls::create_pull(&g, &*http(&ctx.services), &token, &confirm, &a).await?;
        Ok(r)
    });
}
