//! Git, GitHub and Notion: the `git:*`, `github:*` and `notion:*` channels of the Electron main process
//! (`src/main/git.ts`, the git part of `workspace-session.ts`, `github/*.ts`, `notion/notion.ts`).
//!
//! Desktop prompts go through `Shell::window`: `"confirm"` with `{ type, message, detail, buttons }` must return
//! `true` only when the user chose the first button; `"trash"` with `{ path }` returns `true` once the path is in
//! the OS trash. A shell that does not implement them answers "no" (nothing is discarded, created or trashed).
pub mod git;
pub mod github;
pub mod http;
pub mod notion;

use git::{split_relative, trunc, Git};
use orbyte_core::{AppError, AppResult, Ctx, Empty, ErrorCode, Perm, Router, Services};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub fn register(r: &mut Router) {
    register_git(r);
    github::register(r);
    notion::register(r);
}

pub fn init(_services: &Arc<Services>) {}

// ---------------------------------------------------------------- desktop helpers

/// A native yes/no question shown by the backend (diff approval never authorizes these actions). No shell = "no".
pub async fn confirm(s: &Services, kind: &str, button: &str, message: &str, detail: &str) -> bool {
    let shell = s.shell();
    let arg = json!({ "type": kind, "buttons": [button, "Cancel"], "message": trunc(message, 160), "detail": trunc(detail, 600) });
    tokio::task::spawn_blocking(move || matches!(shell.window("confirm", arg), Ok(Value::Bool(true)))).await.unwrap_or(false)
}

/// Moves an absolute path to the OS trash; `Ok(false)` when the shell has no trash.
async fn trash(s: &Services, abs: &Path) -> AppResult<bool> {
    let shell = s.shell();
    let arg = json!({ "path": abs.to_string_lossy() });
    let r = tokio::task::spawn_blocking(move || shell.window("trash", arg)).await.map_err(AppError::internal)??;
    Ok(r == Value::Bool(true))
}

fn git_for(ctx: &Ctx) -> AppResult<Git> {
    Ok(Git::with_git(need_root(ctx)?, git::git_path()))
}

fn ok() -> Value {
    json!({ "ok": true })
}

fn summary(s: String) -> Value {
    json!({ "ok": true, "summary": s })
}

// ---------------------------------------------------------------- requests (src/shared/schemas/workspace.ts)

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

fn check_rel(p: &str) -> AppResult<()> {
    if utf16_len(p) > 1024 {
        return Err(AppError::validation("Invalid request at path: too long"));
    }
    Ok(())
}

/// `z.string().trim().min(1).max(n)`: returns the trimmed value.
fn trimmed(s: &str, max: usize, field: &str) -> AppResult<String> {
    let t = s.trim().to_string();
    let n = utf16_len(&t);
    if n == 0 || n > max {
        return Err(AppError::validation(format!("Invalid request at {field}")));
    }
    Ok(t)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct DiffReq {
    path: String,
    #[serde(default)]
    staged: Option<bool>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct PathsReq {
    paths: Vec<String>,
}
impl PathsReq {
    fn check(self) -> AppResult<Vec<String>> {
        if self.paths.is_empty() || self.paths.len() > 500 {
            return Err(AppError::validation("Invalid request at paths"));
        }
        for p in &self.paths {
            check_rel(p)?;
        }
        Ok(self.paths)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct MessageReq {
    message: String,
}

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct OptMessageReq {
    #[serde(default)]
    message: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct BranchReq {
    name: String,
}

/// `BranchName`: trimmed, 1–200, no leading '-', no control/space or `~^:?*[\`. Vetted again with check-ref-format.
fn branch_name(n: &str) -> AppResult<String> {
    let t = trimmed(n, 200, "name")?;
    if t.starts_with('-') || t.chars().any(|c| (c as u32) <= 32 || c as u32 == 127 || "~^:?*[\\".contains(c)) {
        return Err(AppError::validation("Invalid request at name: Invalid branch name"));
    }
    Ok(t)
}

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct LimitReq {
    #[serde(default)]
    limit: Option<i64>,
    /// Only commits not on the remote's default branch (what a pull request from this branch would contain).
    #[serde(default)]
    since_default: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ShowReq {
    hash: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct BlameReq {
    path: String,
    line: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct IndexReq {
    index: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Side {
    Ours,
    Theirs,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ResolveReq {
    path: String,
    side: Side,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DiscardOut {
    ok: bool,
    discarded: usize,
    cancelled: bool,
}

fn index_ok(i: i64) -> AppResult<i64> {
    if !(0..=99).contains(&i) {
        return Err(AppError::validation("Invalid request at index"));
    }
    Ok(i)
}

/// Untracked files from a discard go to the OS trash, only when they really are inside the open folder.
fn inside_root(root: &Path, rel: &str) -> Option<PathBuf> {
    let parts = split_relative(rel).ok()?;
    let abs = parts.iter().fold(root.to_path_buf(), |a, p| a.join(p));
    let real_root = std::fs::canonicalize(root).ok()?;
    let parent = std::fs::canonicalize(abs.parent()?).ok()?;
    parent.starts_with(&real_root).then_some(abs)
}

fn register_git(r: &mut Router) {
    r.add("git:status", Perm::Read, |ctx: Ctx, _: Empty| async move { git_for(&ctx)?.status().await });
    r.add("git:diff", Perm::Read, |ctx: Ctx, q: DiffReq| async move {
        check_rel(&q.path)?;
        git_for(&ctx)?.diff(&q.path, q.staged.unwrap_or(false)).await
    });
    r.add("git:stage", Perm::Write, |ctx: Ctx, q: PathsReq| async move {
        let p = q.check()?;
        git_for(&ctx)?.stage(&p).await?;
        Ok(ok())
    });
    r.add("git:unstage", Perm::Write, |ctx: Ctx, q: PathsReq| async move {
        let p = q.check()?;
        git_for(&ctx)?.unstage(&p).await?;
        Ok(ok())
    });
    r.add("git:commit", Perm::Write, |ctx: Ctx, q: MessageReq| async move {
        let m = trimmed(&q.message, 4000, "message")?;
        git_for(&ctx)?.commit(&m).await?;
        Ok(ok())
    });
    r.add("git:info", Perm::Read, |ctx: Ctx, _: Empty| async move { git_for(&ctx)?.info().await });
    r.add("git:branches", Perm::Read, |ctx: Ctx, _: Empty| async move { Ok(json!({ "branches": git_for(&ctx)?.branches().await? })) });
    r.add("git:checkout", Perm::Write, |ctx: Ctx, q: BranchReq| async move {
        let n = branch_name(&q.name)?;
        git_for(&ctx)?.checkout(&n).await?;
        Ok(ok())
    });
    r.add("git:createBranch", Perm::Write, |ctx: Ctx, q: BranchReq| async move {
        let n = branch_name(&q.name)?;
        git_for(&ctx)?.create_branch(&n).await?;
        Ok(ok())
    });
    r.add("git:fetch", Perm::Write, |ctx: Ctx, _: Empty| async move { Ok(summary(git_for(&ctx)?.fetch().await?)) });
    r.add("git:pull", Perm::Write, |ctx: Ctx, _: Empty| async move { Ok(summary(git_for(&ctx)?.pull().await?)) });
    r.add("git:push", Perm::Write, |ctx: Ctx, _: Empty| async move {
        let g = git_for(&ctx)?;
        let on_github = g.remotes().await?.iter().any(|r| r.url.to_ascii_lowercase().starts_with("https://github.com/"));
        let token = if on_github && github::auth::login(&ctx.services).is_some() { Some(github::auth::token(&ctx.services)?) } else { None };
        Ok(summary(g.push(token.as_deref()).await?))
    });
    r.add("git:discard", Perm::Write, |ctx: Ctx, q: PathsReq| async move {
        let paths = q.check()?;
        let g = git_for(&ctx)?;
        let mut shown = paths.iter().take(5).cloned().collect::<Vec<_>>().join("\n");
        if paths.len() > 5 {
            shown.push_str(&format!("\n...and {} more", paths.len() - 5));
        }
        let yes = confirm(
            &ctx.services,
            "warning",
            "Discard",
            &format!("Discard changes to {} file(s)?", paths.len()),
            &format!("{shown}\n\nTracked files return to their last staged or committed state and this cannot be undone. Untracked files go to the trash."),
        )
        .await;
        if !yes {
            return Ok(DiscardOut { ok: true, discarded: 0, cancelled: true });
        }
        let r = g.discard(&paths).await?;
        let mut trashed = 0;
        for rel in &r.untracked {
            if let Some(abs) = inside_root(&g.root, rel) {
                if trash(&ctx.services, &abs).await? {
                    trashed += 1;
                }
            }
        }
        Ok(DiscardOut { ok: true, discarded: r.restored + trashed, cancelled: false })
    });
    r.add("git:amend", Perm::Write, |ctx: Ctx, q: OptMessageReq| async move {
        let m = q.message.map(|m| trimmed(&m, 4000, "message")).transpose()?;
        git_for(&ctx)?.amend(m.as_deref()).await?;
        Ok(ok())
    });
    r.add("git:undoCommit", Perm::Write, |ctx: Ctx, _: Empty| async move {
        git_for(&ctx)?.undo_last_commit().await?;
        Ok(ok())
    });
    r.add("git:log", Perm::Read, |ctx: Ctx, q: LimitReq| async move {
        if q.limit.is_some_and(|l| !(1..=200).contains(&l)) {
            return Err(AppError::validation("Invalid request at limit"));
        }
        let g = git_for(&ctx)?;
        Ok(json!({ "commits": if q.since_default { g.log_since_default(q.limit).await? } else { g.log(q.limit).await? } }))
    });
    r.add("git:show", Perm::Read, |ctx: Ctx, q: ShowReq| async move { git_for(&ctx)?.show(&q.hash).await });
    r.add("git:blame", Perm::Read, |ctx: Ctx, q: BlameReq| async move {
        check_rel(&q.path)?;
        if !(1..=10_000_000).contains(&q.line) {
            return Err(AppError::validation("Invalid request at line"));
        }
        git_for(&ctx)?.blame(&q.path, q.line).await
    });
    r.add("git:graph", Perm::Read, |ctx: Ctx, q: LimitReq| async move {
        if q.limit.is_some_and(|l| !(1..=1000).contains(&l)) {
            return Err(AppError::validation("Invalid request at limit"));
        }
        Ok(json!({ "commits": git_for(&ctx)?.graph(q.limit).await? }))
    });
    r.add("git:stashList", Perm::Read, |ctx: Ctx, _: Empty| async move { Ok(json!({ "stashes": git_for(&ctx)?.stash_list().await? })) });
    r.add("git:stashPush", Perm::Write, |ctx: Ctx, q: OptMessageReq| async move {
        let m = q.message.map(|m| trimmed(&m, 200, "message")).transpose()?;
        Ok(summary(git_for(&ctx)?.stash_push(m.as_deref()).await?))
    });
    r.add("git:stashPop", Perm::Write, |ctx: Ctx, q: IndexReq| async move {
        let i = index_ok(q.index)?;
        Ok(summary(git_for(&ctx)?.stash_pop(i).await?))
    });
    r.add("git:stashDrop", Perm::Write, |ctx: Ctx, q: IndexReq| async move {
        let i = index_ok(q.index)?;
        let g = git_for(&ctx)?;
        let yes = confirm(&ctx.services, "warning", "Discard", &format!("Delete stash entry {i}?"), "The stashed changes are removed and this cannot be undone.").await;
        if !yes {
            return Ok(json!({ "ok": true, "cancelled": true }));
        }
        g.stash_drop(i).await?;
        Ok(json!({ "ok": true, "cancelled": false }))
    });
    r.add("git:resolveConflict", Perm::Write, |ctx: Ctx, q: ResolveReq| async move {
        if q.path.is_empty() {
            return Err(AppError::validation("Invalid request at path"));
        }
        check_rel(&q.path)?;
        let side = match q.side {
            Side::Ours => "ours",
            Side::Theirs => "theirs",
        };
        git_for(&ctx)?.resolve_conflict(&q.path, side).await?;
        Ok(ok())
    });
}

/// `NO_WORKSPACE` with the TS wording used by the GitHub flows.
pub(crate) fn need_root(ctx: &Ctx) -> AppResult<PathBuf> {
    ctx.services.root(&ctx.project_id).ok_or_else(|| AppError::new(ErrorCode::NoWorkspace, "No folder is open"))
}
