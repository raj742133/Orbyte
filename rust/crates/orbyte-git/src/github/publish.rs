//! Port of `src/main/github/publish.ts`: create a GitHub repo through the REST API and publish the current branch.
//! The token goes only into the Authorization header here and the child env of git push.
use crate::git::RepoOps;
use crate::http::{Http, HttpRequest};
use orbyte_core::{AppError, AppResult, ErrorCode};
use once_cell::sync::Lazy;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::Duration;

pub static REPO_NAME: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[A-Za-z0-9._-]{1,100}$").unwrap());

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct PublishArgs {
    pub name: String,
    pub private: bool,
    #[serde(default)]
    pub description: Option<String>,
}

impl PublishArgs {
    /// Zod: name regex, description max 350.
    pub fn validate(&self) -> AppResult<()> {
        if !REPO_NAME.is_match(&self.name) {
            return Err(AppError::validation("Invalid request at name: Invalid"));
        }
        if self.description.as_ref().is_some_and(|d| d.encode_utf16().count() > 350) {
            return Err(AppError::validation("Invalid request at description: too long"));
        }
        Ok(())
    }
}

/// `{ ok: true, cancelled, url }` (GithubPublishResult), shared with createPull.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PublishResult {
    pub ok: bool,
    pub cancelled: bool,
    pub url: Option<String>,
}

impl PublishResult {
    pub fn cancelled() -> Self {
        Self { ok: true, cancelled: true, url: None }
    }
    pub fn done(url: String) -> Self {
        Self { ok: true, cancelled: false, url: Some(url) }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PublishCheck {
    pub login: Option<String>,
    pub default_name: String,
    pub has_origin: bool,
    pub has_commits: bool,
    pub warnings: Vec<crate::git::PreflightWarning>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreatedRepo {
    pub html_url: String,
    pub clone_url: String,
    pub full_name: String,
}

static ALREADY: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)already exists").unwrap());

/// Maps GitHub's create-repo failures to messages the user can act on. No retry: a repeat could create twice.
pub fn create_repo_error(status: u16, body: &Value) -> AppError {
    let msg = body.get("message").and_then(Value::as_str).unwrap_or("");
    let errs = serde_json::to_string(body.get("errors").unwrap_or(&json!(""))).unwrap_or_default();
    match status {
        401 => AppError::new(ErrorCode::PermissionDenied, "GitHub rejected the saved sign-in. Sign out and sign in again in Settings."),
        403 => AppError::new(
            ErrorCode::PermissionDenied,
            format!("GitHub refused to create the repository ({}). If it belongs to an organization, that organization may require SSO authorization or restrict repo creation.", if msg.is_empty() { "forbidden" } else { msg }),
        ),
        422 if ALREADY.is_match(&format!("{errs}{msg}")) => AppError::validation("A repository with that name already exists on your account. Choose another name."),
        422 => AppError::validation(format!("GitHub rejected the repository details: {}", if msg.is_empty() { "validation failed" } else { msg })),
        _ => AppError::new(ErrorCode::Internal, format!("GitHub could not create the repository (HTTP {status}{}).", if msg.is_empty() { String::new() } else { format!(": {msg}") })),
    }
}

pub async fn create_repo(http: &dyn Http, token: &str, a: &PublishArgs) -> AppResult<CreatedRepo> {
    if !REPO_NAME.is_match(&a.name) || a.name == "." || a.name == ".." {
        return Err(AppError::validation("Repository name may use letters, digits, \".\", \"-\" and \"_\" only."));
    }
    let mut body = json!({ "name": a.name, "private": a.private, "auto_init": false });
    if let Some(d) = a.description.as_deref().map(|d| crate::git::trunc(d, 350)).filter(|d| !d.is_empty()) {
        body["description"] = json!(d);
    }
    let req = HttpRequest::new("POST", "https://api.github.com/user/repos")
        .header("Authorization", format!("Bearer {token}"))
        .header("Accept", "application/vnd.github+json")
        .header("Content-Type", "application/json")
        .header("User-Agent", "Orbyte-IDE")
        .body(body.to_string())
        .timeout(Duration::from_secs(20));
    let res = http.send(req).await.map_err(|_| AppError::new(ErrorCode::Internal, "Could not reach GitHub to create the repository."))?;
    let body = res.json_or_empty();
    if !res.ok() {
        return Err(create_repo_error(res.status, &body));
    }
    let get = |k: &str| body.get(k).and_then(Value::as_str).map(String::from);
    match (get("html_url"), get("clone_url"), get("full_name")) {
        (Some(h), Some(c), Some(f)) if h.starts_with("https://github.com/") => Ok(CreatedRepo { html_url: h, clone_url: c, full_name: f }),
        _ => Err(AppError::new(ErrorCode::Internal, "GitHub returned an unexpected response when creating the repository.")),
    }
}

static NON_NAME: Lazy<Regex> = Lazy::new(|| Regex::new(r"[^A-Za-z0-9._-]+").unwrap());
static EDGE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[-.]+|[-.]+$").unwrap());

pub fn default_repo_name(folder: &str) -> String {
    let n = NON_NAME.replace_all(folder, "-");
    let n = EDGE.replace_all(&n, "");
    let n = crate::git::trunc(&n, 100);
    if n.is_empty() {
        "project".into()
    } else {
        n
    }
}

pub async fn publish_check(git: &dyn RepoOps, login: Option<String>, folder_name: &str) -> AppResult<PublishCheck> {
    let (remotes, info, warnings) = futures::try_join!(git.remotes(), git.info(), git.preflight())?;
    Ok(PublishCheck { login, default_name: default_repo_name(folder_name), has_origin: remotes.iter().any(|r| r.name == "origin"), has_commits: info.has_commits, warnings })
}

/// Confirmation callback: `(message, detail) -> yes?`
pub type Confirm<'a> = &'a (dyn Fn(String, String) -> futures::future::BoxFuture<'static, bool> + Send + Sync);

pub async fn publish(git: &dyn RepoOps, http: &dyn Http, token: &str, confirm: Confirm<'_>, a: &PublishArgs) -> AppResult<PublishResult> {
    let info = git.info().await?;
    let Some(branch) = info.branch else { return Err(AppError::new(ErrorCode::Internal, "Switch to a branch before publishing")) };
    if !info.has_commits {
        return Err(AppError::new(ErrorCode::Internal, "Commit something before publishing"));
    }
    if git.remotes().await?.iter().any(|r| r.name == "origin") {
        return Err(AppError::validation("This folder already has an \"origin\" remote; Orbyte will not replace it."));
    }
    let yes = confirm(
        format!("Create {} GitHub repository \"{}\" and push \"{branch}\" to it?", if a.private { "private" } else { "PUBLIC" }, a.name),
        format!(
            "This creates a new repository on your GitHub account, adds it as the \"origin\" remote, and pushes the current branch (not forced).{}",
            if a.private { "" } else { "\n\nA public repository is visible to everyone." }
        ),
    )
    .await;
    if !yes {
        return Ok(PublishResult::cancelled());
    }
    let repo = create_repo(http, token, a).await?;
    git.add_remote("origin", &repo.clone_url).await?;
    if let Err(e) = git.push(Some(token)).await {
        return Err(AppError::new(ErrorCode::Internal, format!("Created {} and added it as origin, but the push failed: {}. Use Publish Branch again to retry.", repo.full_name, e.message)));
    }
    Ok(PublishResult::done(repo.html_url))
}
