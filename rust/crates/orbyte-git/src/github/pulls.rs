//! Port of `src/main/github/pulls.ts`: list open pull requests, issues and repositories, and open a pull request.
//! Everything GitHub returns is untrusted text: only plain strings and validated github.com links leave this file.
use super::publish::{Confirm, PublishResult};
use crate::git::{trunc, RepoOps};
use crate::http::{Http, HttpRequest};
use orbyte_core::{AppError, AppResult, ErrorCode};
use once_cell::sync::Lazy;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::Duration;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RepoRef {
    pub owner: String,
    pub repo: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PullItem {
    pub number: i64,
    pub title: String,
    pub author: String,
    pub draft: bool,
    pub head: String,
    pub base: String,
    pub url: String,
    /// CI on the head commit: "passed", "failed" or "pending"; absent when there are no checks or they could not be read.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checks: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct IssueItem {
    pub number: i64,
    pub title: String,
    pub author: String,
    pub labels: Vec<String>,
    pub url: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RepoItem {
    pub full_name: String,
    pub url: String,
    pub is_private: bool,
    pub description: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct Page<T> {
    pub items: Vec<T>,
    pub more: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct Repos {
    pub items: Vec<RepoItem>,
}

static REMOTE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^(?:https://github\.com/|git@github\.com:)([A-Za-z0-9._-]+)/([A-Za-z0-9._-]+?)(?:\.git)?/?$").unwrap());

/// Owner and repo of a github.com https or ssh remote URL, or None for anything else.
pub fn parse_github_remote(url: &str) -> Option<RepoRef> {
    let m = REMOTE.captures(url.trim())?;
    Some(RepoRef { owner: m[1].to_string(), repo: m[2].to_string() })
}

pub async fn origin_repo(git: &dyn RepoOps) -> AppResult<RepoRef> {
    let remotes = git.remotes().await?;
    remotes
        .iter()
        .find(|r| r.name == "origin")
        .and_then(|o| parse_github_remote(&o.url))
        .ok_or_else(|| AppError::validation("This folder has no github.com \"origin\" remote. Publish it to GitHub first."))
}

static ALREADY: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)already exists").unwrap());

pub fn github_error(status: u16, body: &Value, what: &str) -> AppError {
    let msg = body.get("message").and_then(Value::as_str).map(|m| trunc(m, 200)).unwrap_or_default();
    let or = |d: &str| if msg.is_empty() { d.to_string() } else { msg.clone() };
    match status {
        401 => AppError::new(ErrorCode::PermissionDenied, "GitHub rejected the saved sign-in. Sign out and sign in again in Settings."),
        403 | 429 => AppError::new(ErrorCode::PermissionDenied, format!("GitHub refused {what} ({}). You may lack access, hit a rate limit, or an organization may require SSO authorization.", or("forbidden"))),
        404 => AppError::new(ErrorCode::Internal, format!("GitHub could not find that repository while {what}. It may be private and your sign-in cannot see it, or it was renamed.")),
        422 => {
            let errs = serde_json::to_string(body.get("errors").unwrap_or(&json!(""))).unwrap_or_default();
            AppError::validation(format!("GitHub rejected the request: {}{}", or("validation failed"), if ALREADY.is_match(&errs) { " (a pull request for this branch already exists)" } else { "" }))
        }
        _ => AppError::new(ErrorCode::Internal, format!("GitHub returned {status} while {what}.")),
    }
}

async fn call(http: &dyn Http, token: &str, path: &str, what: &str, post: Option<String>) -> AppResult<Value> {
    let mut req = HttpRequest::new(if post.is_some() { "POST" } else { "GET" }, format!("https://api.github.com{path}"))
        .header("Authorization", format!("Bearer {token}"))
        .header("Accept", "application/vnd.github+json")
        .header("User-Agent", "Orbyte-IDE")
        .timeout(Duration::from_secs(20));
    if let Some(b) = post {
        req = req.header("Content-Type", "application/json").body(b);
    }
    let res = http.send(req).await.map_err(|_| AppError::new(ErrorCode::Internal, format!("Could not reach GitHub while {what}.")))?;
    let j = res.json_or_empty();
    if !res.ok() {
        return Err(github_error(res.status, &j, what));
    }
    Ok(j)
}

fn link(v: Option<&Value>) -> String {
    match v.and_then(Value::as_str) {
        Some(s) if s.starts_with("https://github.com/") => s.to_string(),
        _ => String::new(),
    }
}

fn st(v: Option<&Value>, max: usize) -> String {
    v.and_then(Value::as_str).map(|s| trunc(s, max)).unwrap_or_default()
}

/// JS `typeof x === 'number'` integer for the schema's `z.number().int()`.
fn int(v: Option<&Value>) -> Option<i64> {
    let v = v?;
    v.as_i64().or_else(|| v.as_f64().filter(|f| f.fract() == 0.0).map(|f| f as i64))
}

const PER_PAGE: usize = 30;

/// The signed-in user's repositories, most recently pushed first (clone picker).
pub async fn list_repos(http: &dyn Http, token: &str) -> AppResult<Repos> {
    let j = call(http, token, "/user/repos?sort=pushed&per_page=100&affiliation=owner,collaborator,organization_member", "listing repositories", None).await?;
    let Some(arr) = j.as_array() else { return Err(AppError::new(ErrorCode::Internal, "GitHub returned an unexpected repository list.")) };
    let items = arr
        .iter()
        .filter_map(|r| {
            let url = link(r.get("html_url"));
            let full_name = st(r.get("full_name"), 200);
            (!url.is_empty() && !full_name.is_empty()).then(|| RepoItem { full_name, url, is_private: r.get("private") == Some(&Value::Bool(true)), description: st(r.get("description"), 200) })
        })
        .collect();
    Ok(Repos { items })
}

pub async fn list_pulls(http: &dyn Http, token: &str, r: &RepoRef, page: u32) -> AppResult<Page<PullItem>> {
    let j = call(http, token, &format!("/repos/{}/{}/pulls?state=open&per_page={PER_PAGE}&page={page}", r.owner, r.repo), "listing pull requests", None).await?;
    let Some(arr) = j.as_array() else { return Err(AppError::new(ErrorCode::Internal, "GitHub returned an unexpected pull request list.")) };
    let items = arr
        .iter()
        .filter_map(|p| {
            let url = link(p.get("html_url"));
            let number = int(p.get("number"))?;
            if url.is_empty() {
                return None;
            }
            Some(PullItem {
                number,
                title: st(p.get("title"), 300),
                author: st(p.pointer("/user/login"), 80),
                draft: p.get("draft") == Some(&Value::Bool(true)),
                head: st(p.pointer("/head/ref"), 200),
                base: st(p.pointer("/base/ref"), 200),
                url,
                checks: None,
            })
        })
        .collect::<Vec<_>>();
    // CI status for the first few pull requests (one request each); a failure here leaves the status out.
    let shas: Vec<String> = arr.iter().filter(|p| !link(p.get("html_url")).is_empty() && int(p.get("number")).is_some()).map(|p| st(p.pointer("/head/sha"), 64)).collect();
    let mut items = items;
    for (item, sha) in items.iter_mut().zip(shas).take(CHECKS_FOR) {
        if sha.len() == 40 && sha.bytes().all(|b| b.is_ascii_hexdigit()) {
            if let Ok(j) = call(http, token, &format!("/repos/{}/{}/commits/{sha}/check-runs?per_page=100", r.owner, r.repo), "reading checks", None).await {
                item.checks = summarize_checks(&j);
            }
        }
    }
    Ok(Page { items, more: arr.len() >= PER_PAGE })
}

const CHECKS_FOR: usize = 10;

/// One word for a commit's check runs: any failure wins, then anything still running, else passed.
pub fn summarize_checks(j: &Value) -> Option<String> {
    let runs = j.get("check_runs")?.as_array()?;
    if runs.is_empty() {
        return None;
    }
    let mut pending = false;
    for c in runs {
        if c.get("status").and_then(Value::as_str) != Some("completed") {
            pending = true;
            continue;
        }
        if matches!(c.get("conclusion").and_then(Value::as_str), Some("failure" | "timed_out" | "cancelled" | "action_required" | "startup_failure")) {
            return Some("failed".into());
        }
    }
    Some(if pending { "pending" } else { "passed" }.into())
}

pub async fn list_issues(http: &dyn Http, token: &str, r: &RepoRef, page: u32) -> AppResult<Page<IssueItem>> {
    let j = call(http, token, &format!("/repos/{}/{}/issues?state=open&per_page={PER_PAGE}&page={page}", r.owner, r.repo), "listing issues", None).await?;
    let Some(arr) = j.as_array() else { return Err(AppError::new(ErrorCode::Internal, "GitHub returned an unexpected issue list.")) };
    let items = arr
        .iter()
        .filter_map(|i| {
            let url = link(i.get("html_url"));
            let number = int(i.get("number"))?;
            if i.get("pull_request").is_some() || url.is_empty() {
                return None;
            }
            let labels = i.get("labels").and_then(Value::as_array).map(|ls| ls.iter().map(|l| st(l.get("name"), 50)).filter(|s| !s.is_empty()).collect()).unwrap_or_default();
            Some(IssueItem { number, title: st(i.get("title"), 300), author: st(i.pointer("/user/login"), 80), labels, url })
        })
        .collect();
    // raw count: the issues endpoint also returns pull requests, filtered out above
    Ok(Page { items, more: arr.len() >= PER_PAGE })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct CreatePullArgs {
    pub title: String,
    #[serde(default)]
    pub body: Option<String>,
    pub draft: bool,
}

impl CreatePullArgs {
    /// Zod: title trimmed 1..=256, body max 20000. Returns the trimmed args.
    pub fn validated(mut self) -> AppResult<Self> {
        self.title = self.title.trim().to_string();
        let n = self.title.encode_utf16().count();
        if n == 0 || n > 256 {
            return Err(AppError::validation("Invalid request at title"));
        }
        if self.body.as_ref().is_some_and(|b| b.encode_utf16().count() > 20_000) {
            return Err(AppError::validation("Invalid request at body"));
        }
        Ok(self)
    }
}

/// Opens a PR from the current branch into the repository's default branch. The branch must already be pushed. No retry: a repeat could open two.
pub async fn create_pull(git: &dyn RepoOps, http: &dyn Http, token: &(dyn Fn() -> AppResult<String> + Send + Sync), confirm: Confirm<'_>, a: &CreatePullArgs) -> AppResult<PublishResult> {
    let info = git.info().await?;
    let Some(branch) = info.branch else { return Err(AppError::validation("Switch to a branch before opening a pull request.")) };
    if info.upstream.is_none() {
        return Err(AppError::validation("Push this branch to GitHub first (Publish or Push)."));
    }
    if info.ahead > 0 {
        return Err(AppError::validation("This branch has commits GitHub does not have yet. Push first."));
    }
    let r = origin_repo(git).await?;
    let token = token()?;
    let meta = call(http, &token, &format!("/repos/{}/{}", r.owner, r.repo), "reading the repository", None).await?;
    let base = st(meta.get("default_branch"), 200);
    if base.is_empty() {
        return Err(AppError::new(ErrorCode::Internal, "GitHub did not report the default branch."));
    }
    if base == branch {
        return Err(AppError::validation(format!("You are on the default branch \"{base}\". Switch to a feature branch to open a pull request.")));
    }
    let yes = confirm(
        format!("Open {}pull request on {}/{}: \"{branch}\" into \"{base}\"?", if a.draft { "a draft " } else { "a " }, r.owner, r.repo),
        format!("Title: {}\n\nThis creates a pull request on GitHub under your account. Nothing is merged.", a.title),
    )
    .await;
    if !yes {
        return Ok(PublishResult::cancelled());
    }
    let body = json!({ "title": a.title, "head": branch, "base": base, "body": a.body.clone().unwrap_or_default(), "draft": a.draft });
    let created = call(http, &token, &format!("/repos/{}/{}/pulls", r.owner, r.repo), "opening the pull request", Some(body.to_string())).await?;
    let url = link(created.get("html_url"));
    if url.is_empty() {
        return Err(AppError::new(ErrorCode::Internal, "GitHub returned an unexpected response when opening the pull request."));
    }
    Ok(PublishResult::done(url))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parses_github_remotes_only() {
        let rr = |o: &str, r: &str| Some(RepoRef { owner: o.into(), repo: r.into() });
        assert_eq!(parse_github_remote("https://github.com/me/proj.git"), rr("me", "proj"));
        assert_eq!(parse_github_remote("https://github.com/me/proj"), rr("me", "proj"));
        assert_eq!(parse_github_remote("git@github.com:me/proj.git"), rr("me", "proj"));
        assert_eq!(parse_github_remote("https://evil.example/me/proj"), None);
        assert_eq!(parse_github_remote("https://github.com.evil.example/me/proj"), None);
        assert_eq!(parse_github_remote("https://github.com/me/proj/../x"), None);
    }
    #[test]
    fn summarizes_check_runs() {
        assert_eq!(summarize_checks(&json!({ "check_runs": [] })), None);
        assert_eq!(summarize_checks(&json!([])), None);
        let done = |c: &str| json!({ "status": "completed", "conclusion": c });
        assert_eq!(summarize_checks(&json!({ "check_runs": [done("success"), done("skipped")] })).as_deref(), Some("passed"));
        assert_eq!(summarize_checks(&json!({ "check_runs": [done("success"), { "status": "in_progress" }] })).as_deref(), Some("pending"));
        assert_eq!(summarize_checks(&json!({ "check_runs": [{ "status": "queued" }, done("failure")] })).as_deref(), Some("failed"));
    }

    #[test]
    fn error_mapping() {
        assert!(github_error(403, &json!({"message": "rate limit"}), "x").message.contains("rate limit"));
        assert!(github_error(401, &json!({}), "x").message.contains("Sign out and sign in"));
        assert!(github_error(404, &json!({}), "x").message.contains("private"));
    }
}
