//! Ports of tests/unit/github-auth.test.ts, tests/unit/github-pulls.test.ts and the REST parts of
//! tests/integration/git-g3.test.ts, with a faked HTTP layer. No network, no real token.
mod common;
use common::*;
use futures::FutureExt;
use orbyte_core::{AppError, AppResult, ErrorCode, MemorySecrets, SecretStore, Services};
use orbyte_git::git::{GitInfo, GitRemote, PreflightWarning, RepoOps};
use orbyte_git::github::publish::{create_repo, publish, PublishArgs, PublishResult};
use orbyte_git::github::pulls::{create_pull, list_issues, list_pulls, list_repos, origin_repo, CreatePullArgs, RepoRef};
use orbyte_git::github::{auth, GITHUB_ITEM_URL};
use orbyte_git::http::set_http;
use parking_lot::Mutex;
use serde_json::{json, Map, Value};
use std::sync::Arc;
use std::time::Duration;

const TOKEN: &str = "gho_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const CID: &str = "Iv1.testclientid01";

// ---------------------------------------------------------------- device flow

struct Auth {
    s: Arc<Services>,
    http: Arc<FakeHttp>,
    shell: Arc<FakeShell>,
    times: Arc<Mutex<Vec<tokio::time::Instant>>>,
}

fn setup(replies: Vec<Value>, client_id: Option<&str>) -> Auth {
    let s = Services::for_tests();
    if let Some(c) = client_id {
        let mut m = Map::new();
        m.insert("githubClientId".into(), json!(c));
        s.settings.update(m).unwrap();
    }
    let queue = Arc::new(Mutex::new(replies));
    let times = Arc::new(Mutex::new(vec![]));
    let t2 = times.clone();
    let http = FakeHttp::new(move |req, _| {
        if req.url.ends_with("/login/device/code") {
            return reply(200, json!({ "device_code": "dev123", "user_code": "ABCD-1234", "verification_uri": "https://evil.example/x", "interval": 1, "expires_in": 900 }));
        }
        if req.url.ends_with("/login/oauth/access_token") {
            t2.lock().push(tokio::time::Instant::now());
            let mut q = queue.lock();
            let next = if q.is_empty() { json!({ "error": "authorization_pending" }) } else { q.remove(0) };
            return reply(200, next);
        }
        if req.url == "https://api.github.com/user" {
            return reply(200, json!({ "login": "octo" }));
        }
        Err(format!("unexpected {}", req.url))
    });
    set_http(&s, http.clone());
    let shell = FakeShell::new(false);
    s.set_shell(shell.clone());
    Auth { s, http, shell, times }
}

async fn settle(s: &Services) {
    for _ in 0..200 {
        if auth::state(s).phase != "pending" {
            return;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

fn ok_token(scope: &str) -> Value {
    json!({ "access_token": TOKEN, "scope": scope, "token_type": "bearer" })
}

#[tokio::test(start_paused = true)]
async fn unconfigured_without_client_id() {
    let a = setup(vec![], None);
    std::env::remove_var("ORBYTE_GITHUB_CLIENT_ID");
    assert!(!auth::state(&a.s).configured);
    assert!(auth::sign_in(&a.s).await.unwrap_err().message.contains("not configured"));
}

#[tokio::test(start_paused = true)]
async fn signs_in_with_slow_down_and_stores_token() {
    let a = setup(vec![json!({ "error": "authorization_pending" }), json!({ "error": "slow_down", "interval": 10 }), ok_token("repo,read:user")], Some(CID));
    let st = auth::sign_in(&a.s).await.unwrap();
    assert_eq!((st.phase, st.user_code.as_deref(), st.verification_uri.as_deref()), ("pending", Some("ABCD-1234"), Some(auth::DEVICE_VERIFY_URL)));
    assert_eq!(*a.shell.opened.lock(), vec![auth::DEVICE_VERIFY_URL.to_string()]);
    assert!(a.http.calls.lock()[0].body.as_deref().unwrap().contains("scope=repo+read%3Auser"));
    let start = tokio::time::Instant::now();
    settle(&a.s).await;
    let st = auth::state(&a.s);
    assert_eq!((st.phase, st.login.as_deref(), st.error.clone()), ("signedIn", Some("octo"), None));
    // slow_down raised the interval: 1s, 1s, then 10s between polls.
    let t = a.times.lock().clone();
    assert_eq!(t.len(), 3);
    assert_eq!(t[0] - start, Duration::from_secs(1));
    assert_eq!(t[1] - t[0], Duration::from_secs(1));
    assert_eq!(t[2] - t[1], Duration::from_secs(10));
    assert_eq!(auth::token(&a.s).unwrap(), TOKEN);
    assert!(!serde_json::to_string(&auth::state(&a.s)).unwrap().contains(TOKEN));
}

#[tokio::test(start_paused = true)]
async fn reports_errors_without_storing() {
    for (err, msg) in [("expired_token", "expired"), ("access_denied", "denied"), ("incorrect_client_credentials", "incorrect_client_credentials")] {
        let a = setup(vec![json!({ "error": err })], Some(CID));
        auth::sign_in(&a.s).await.unwrap();
        settle(&a.s).await;
        let st = auth::state(&a.s);
        assert_eq!(st.phase, "idle");
        assert!(st.error.unwrap().contains(msg));
        assert!(a.s.secrets.get(auth::TOKEN_SECRET).unwrap().is_none());
    }
}

#[tokio::test(start_paused = true)]
async fn rejects_a_token_without_repo_scope() {
    let a = setup(vec![ok_token("read:user")], Some(CID));
    auth::sign_in(&a.s).await.unwrap();
    settle(&a.s).await;
    assert!(auth::state(&a.s).error.unwrap().contains("repo"));
    assert!(a.s.secrets.get(auth::TOKEN_SECRET).unwrap().is_none());
}

#[tokio::test(start_paused = true)]
async fn cancel_and_sign_out() {
    let a = setup(vec![], Some(CID));
    auth::sign_in(&a.s).await.unwrap();
    let c = auth::cancel(&a.s);
    assert_eq!((c.phase, c.error), ("idle", None));
    let b = setup(vec![ok_token("repo,read:user")], Some(CID));
    auth::sign_in(&b.s).await.unwrap();
    settle(&b.s).await;
    assert_eq!(auth::state(&b.s).phase, "signedIn");
    assert_eq!(auth::sign_out(&b.s).unwrap().phase, "idle");
    assert!(b.s.secrets.get(auth::TOKEN_SECRET).unwrap().is_none());
    assert!(auth::token(&b.s).unwrap_err().message.contains("Not signed in"));
}

/// A secret store whose user declines saving.
struct Declining;
impl SecretStore for Declining {
    fn get(&self, _: &str) -> AppResult<Option<String>> {
        Ok(None)
    }
    fn set(&self, _: &str, _: &str) -> AppResult<()> {
        Err(AppError::new(ErrorCode::PermissionDenied, "no"))
    }
    fn delete(&self, _: &str) -> AppResult<()> {
        Ok(())
    }
}

#[tokio::test(start_paused = true)]
async fn declined_secret_store_is_an_error() {
    let base = setup(vec![ok_token("repo,read:user")], Some(CID));
    let s = Services::new(Arc::new(orbyte_core::RecordingEmitter::default()), base.s.settings.clone(), Arc::new(Declining), base.s.user_data.clone(), base.s.resources.clone());
    set_http(&s, base.http.clone());
    auth::sign_in(&s).await.unwrap();
    settle(&s).await;
    let st = auth::state(&s);
    assert_eq!((st.phase, st.error.as_deref()), ("idle", Some("Saving the token was not approved.")));
    let _ = MemorySecrets::default();
}

// ---------------------------------------------------------------- fake repo for publish / pull requests

struct FakeRepo {
    branch: Option<String>,
    upstream: Option<String>,
    ahead: i64,
    commits: bool,
    origin: Option<String>,
    push_fails: bool,
    log: Mutex<Vec<String>>,
}

impl Default for FakeRepo {
    fn default() -> Self {
        Self { branch: Some("feat".into()), upstream: Some("origin/feat".into()), ahead: 0, commits: true, origin: Some("https://github.com/me/proj.git".into()), push_fails: false, log: Mutex::new(vec![]) }
    }
}

#[async_trait::async_trait]
impl RepoOps for FakeRepo {
    async fn info(&self) -> AppResult<GitInfo> {
        Ok(GitInfo { is_repo: true, branch: self.branch.clone(), upstream: self.upstream.clone(), ahead: self.ahead, behind: 0, has_commits: self.commits, remotes: vec![] })
    }
    async fn remotes(&self) -> AppResult<Vec<GitRemote>> {
        Ok(self.origin.iter().map(|u| GitRemote { name: "origin".into(), url: u.clone() }).collect())
    }
    async fn add_remote(&self, name: &str, url: &str) -> AppResult<()> {
        self.log.lock().push(format!("addRemote {name} {url}"));
        Ok(())
    }
    async fn push(&self, token: Option<&str>) -> AppResult<String> {
        self.log.lock().push(format!("push {}", if token == Some(TOKEN) { "with-token" } else { "no-token" }));
        if self.push_fails {
            return Err(AppError::new(ErrorCode::Internal, "boom"));
        }
        Ok("ok".into())
    }
    async fn preflight(&self) -> AppResult<Vec<PreflightWarning>> {
        Ok(vec![])
    }
}

fn yes(v: bool) -> impl Fn(String, String) -> futures::future::BoxFuture<'static, bool> + Send + Sync {
    move |_, _| async move { v }.boxed()
}

fn tok() -> AppResult<String> {
    Ok("tok".into())
}

// ---------------------------------------------------------------- pulls / issues / repos

fn me_proj() -> RepoRef {
    RepoRef { owner: "me".into(), repo: "proj".into() }
}

#[tokio::test]
async fn origin_repo_needs_a_github_origin() {
    let none = FakeRepo { origin: None, ..Default::default() };
    assert!(origin_repo(&none).await.unwrap_err().message.contains("no github.com \"origin\""));
    let gl = FakeRepo { origin: Some("https://gitlab.com/a/b".into()), ..Default::default() };
    assert!(origin_repo(&gl).await.unwrap_err().message.contains("no github.com \"origin\""));
}

#[tokio::test]
async fn maps_pulls_and_keeps_token_in_header() {
    let h = FakeHttp::new(|_, _| {
        reply(200, json!([
            { "number": 3, "title": "T", "user": { "login": "bob" }, "draft": true, "head": { "ref": "f" }, "base": { "ref": "main" }, "html_url": "https://github.com/me/proj/pull/3" },
            { "number": 4, "title": "bad", "html_url": "javascript:alert(1)" }
        ]))
    });
    let r = list_pulls(&*h, "tok", &me_proj(), 1).await.unwrap();
    assert_eq!(serde_json::to_value(&r).unwrap(), json!({ "items": [{ "number": 3, "title": "T", "author": "bob", "draft": true, "head": "f", "base": "main", "url": "https://github.com/me/proj/pull/3" }], "more": false }));
    let c = h.calls.lock()[0].clone();
    assert_eq!(c.url, "https://api.github.com/repos/me/proj/pulls?state=open&per_page=30&page=1");
    assert_eq!(c.get_header("Authorization"), Some("Bearer tok"));
}

#[tokio::test]
async fn filters_pull_requests_out_of_issues_and_pages() {
    let h = FakeHttp::new(|_, _| {
        reply(200, json!([
            { "number": 1, "title": "bug", "user": { "login": "a" }, "labels": [{ "name": "x" }], "html_url": "https://github.com/me/proj/issues/1" },
            { "number": 2, "title": "pr", "pull_request": {}, "html_url": "https://github.com/me/proj/pull/2" }
        ]))
    });
    let r = list_issues(&*h, "t", &me_proj(), 1).await.unwrap();
    assert_eq!(serde_json::to_value(&r).unwrap(), json!({ "items": [{ "number": 1, "title": "bug", "author": "a", "labels": ["x"], "url": "https://github.com/me/proj/issues/1" }], "more": false }));
    let full: Vec<Value> = (1..=30).map(|n| json!({ "number": n, "title": "t", "html_url": format!("https://github.com/me/proj/pull/{n}") })).collect();
    let h = FakeHttp::new(move |_, _| reply(200, Value::Array(full.clone())));
    assert!(list_pulls(&*h, "tok", &me_proj(), 2).await.unwrap().more);
    assert!(h.calls.lock()[0].url.contains("per_page=30&page=2"));
}

#[tokio::test]
async fn maps_list_errors() {
    let h = FakeHttp::new(|_, _| reply(401, json!({})));
    assert!(list_pulls(&*h, "t", &me_proj(), 1).await.unwrap_err().message.contains("Sign out and sign in"));
    let h = FakeHttp::new(|_, _| reply(404, json!({})));
    assert!(list_issues(&*h, "t", &me_proj(), 1).await.unwrap_err().message.contains("private"));
}

#[tokio::test]
async fn lists_repos_and_rejects_non_arrays() {
    let h = FakeHttp::new(|_, _| reply(200, json!([{ "full_name": "me/a", "html_url": "https://github.com/me/a", "private": true, "description": "desc" }, { "full_name": "me/b", "html_url": "https://evil.example/me/b" }])));
    let r = list_repos(&*h, "tok").await.unwrap();
    assert_eq!(serde_json::to_value(&r).unwrap(), json!({ "items": [{ "fullName": "me/a", "url": "https://github.com/me/a", "isPrivate": true, "description": "desc" }] }));
    assert!(!h.calls.lock()[0].url.contains("tok"));
    let h = FakeHttp::new(|_, _| reply(200, json!({ "message": "x" })));
    assert!(list_repos(&*h, "t").await.unwrap_err().message.contains("unexpected repository list"));
}

fn pr_http() -> Arc<FakeHttp> {
    FakeHttp::new(|req, _| if req.url.ends_with("/pulls") { reply(201, json!({ "html_url": "https://github.com/me/proj/pull/9" })) } else { reply(200, json!({ "default_branch": "main" })) })
}

fn pr(title: &str, draft: bool) -> CreatePullArgs {
    serde_json::from_value(json!({ "title": title, "body": "b", "draft": draft })).unwrap()
}

#[tokio::test]
async fn create_pull_asks_then_opens() {
    let h = pr_http();
    let r = create_pull(&FakeRepo::default(), &*h, &tok, &yes(true), &pr("Hello", false)).await.unwrap();
    assert_eq!(r, PublishResult { ok: true, cancelled: false, url: Some("https://github.com/me/proj/pull/9".into()) });
    assert_eq!(h.urls(), vec!["GET https://api.github.com/repos/me/proj", "POST https://api.github.com/repos/me/proj/pulls"]);
    let h = pr_http();
    let r = create_pull(&FakeRepo::default(), &*h, &tok, &yes(false), &pr("x", true)).await.unwrap();
    assert_eq!(r, PublishResult::cancelled());
    assert!(!h.urls().iter().any(|u| u.starts_with("POST")));
}

#[tokio::test]
async fn create_pull_refuses_before_network() {
    let h = pr_http();
    let cases: [(FakeRepo, &str); 3] = [
        (FakeRepo { upstream: None, ..Default::default() }, "Push this branch"),
        (FakeRepo { ahead: 2, ..Default::default() }, "Push first"),
        (FakeRepo { branch: None, ..Default::default() }, "branch"),
    ];
    for (repo, msg) in cases {
        assert!(create_pull(&repo, &*h, &tok, &yes(true), &pr("x", false)).await.unwrap_err().message.contains(msg));
    }
    assert!(h.urls().is_empty());
    let main = FakeRepo { branch: Some("main".into()), ..Default::default() };
    assert!(create_pull(&main, &*h, &tok, &yes(true), &pr("x", false)).await.unwrap_err().message.contains("default branch"));
    assert!(!h.urls().iter().any(|u| u.starts_with("POST")));
}

#[tokio::test]
async fn duplicate_pr_and_hostile_link() {
    let h = FakeHttp::new(|req, _| if req.url.ends_with("/pulls") { reply(422, json!({ "message": "Validation Failed", "errors": [{ "message": "A pull request already exists for me:feat" }] })) } else { reply(200, json!({ "default_branch": "main" })) });
    assert!(create_pull(&FakeRepo::default(), &*h, &tok, &yes(true), &pr("x", false)).await.unwrap_err().message.contains("already exists"));
    assert_eq!(h.urls().iter().filter(|u| u.ends_with("/pulls")).count(), 1);
    let h = FakeHttp::new(|req, _| if req.url.ends_with("/pulls") { reply(201, json!({ "html_url": "https://evil.example/x" })) } else { reply(200, json!({ "default_branch": "main" })) });
    assert!(create_pull(&FakeRepo::default(), &*h, &tok, &yes(true), &pr("x", false)).await.unwrap_err().message.contains("unexpected response"));
}

#[test]
fn open_url_contract() {
    let ok = |u: &str| GITHUB_ITEM_URL.is_match(u);
    assert!(ok("https://github.com/me/proj/pull/3"));
    assert!(ok("https://github.com/me/proj/issues/12"));
    assert!(!ok("https://github.com.evil.io/me/proj/pull/3"));
    assert!(!ok("http://github.com/me/proj/pull/3"));
    assert!(!ok("https://github.com/me/proj/pull/3?x=1"));
    assert!(!ok("file:///c:/windows/system32/calc.exe"));
}

// ---------------------------------------------------------------- createRepo / publish (git-g3.test.ts)

fn ok_repo() -> Value {
    json!({ "html_url": "https://github.com/octo/demo", "clone_url": "https://github.com/octo/demo.git", "full_name": "octo/demo" })
}

fn demo() -> PublishArgs {
    serde_json::from_value(json!({ "name": "demo", "private": true })).unwrap()
}

#[tokio::test]
async fn creates_a_private_repo_without_auto_init() {
    let h = FakeHttp::new(|_, _| reply(201, ok_repo()));
    let r = create_repo(&*h, TOKEN, &demo()).await.unwrap();
    assert_eq!((r.html_url.as_str(), r.full_name.as_str()), ("https://github.com/octo/demo", "octo/demo"));
    let c = h.calls.lock()[0].clone();
    assert_eq!(c.url, "https://api.github.com/user/repos");
    let b = body_json(&c);
    assert_eq!((b["name"].clone(), b["private"].clone(), b["auto_init"].clone()), (json!("demo"), json!(true), json!(false)));
    assert!(!c.body.unwrap().contains(TOKEN));
}

#[tokio::test]
async fn maps_create_errors_once_each() {
    for (status, body, msg) in [
        (422, json!({ "message": "Repository creation failed.", "errors": [{ "message": "name already exists on this account" }] }), "already exists on your account"),
        (403, json!({ "message": "Resource protected by organization SAML enforcement" }), "organization"),
        (401, json!({ "message": "Bad credentials" }), "sign in again"),
    ] {
        let h = FakeHttp::new(move |_, _| reply(status, body.clone()));
        assert!(create_repo(&*h, TOKEN, &demo()).await.unwrap_err().message.contains(msg));
        assert_eq!(h.calls.lock().len(), 1);
    }
    let h = FakeHttp::new(|_, _| reply(201, json!({ "html_url": "https://evil.example/x", "clone_url": "x", "full_name": "y" })));
    assert!(create_repo(&*h, TOKEN, &demo()).await.unwrap_err().message.contains("unexpected response"));
    let bad: PublishArgs = serde_json::from_value(json!({ "name": "../x", "private": true })).unwrap();
    let h = FakeHttp::new(|_, _| Err("should not be called".into()));
    assert!(create_repo(&*h, TOKEN, &bad).await.unwrap_err().message.contains("Repository name"));
    assert!(h.calls.lock().is_empty());
}

#[tokio::test]
async fn publish_orchestration() {
    let fresh = || FakeRepo { branch: Some("main".into()), upstream: None, origin: None, ..Default::default() };
    let h = FakeHttp::new(|_, _| reply(201, ok_repo()));
    let g = fresh();
    assert_eq!(publish(&g, &*h, TOKEN, &yes(true), &demo()).await.unwrap(), PublishResult { ok: true, cancelled: false, url: Some("https://github.com/octo/demo".into()) });
    assert_eq!(h.urls(), vec!["POST https://api.github.com/user/repos"]);
    assert_eq!(*g.log.lock(), vec!["addRemote origin https://github.com/octo/demo.git".to_string(), "push with-token".into()]);

    let h = FakeHttp::new(|_, _| reply(201, ok_repo()));
    let g = fresh();
    assert_eq!(publish(&g, &*h, TOKEN, &yes(false), &demo()).await.unwrap(), PublishResult::cancelled());
    assert!(h.urls().is_empty() && g.log.lock().is_empty());

    let with_origin = FakeRepo { origin: Some("https://github.com/a/b.git".into()), ..fresh() };
    assert!(publish(&with_origin, &*h, TOKEN, &yes(true), &demo()).await.unwrap_err().message.contains("already has an \"origin\""));
    let no_commits = FakeRepo { commits: false, ..fresh() };
    assert!(publish(&no_commits, &*h, TOKEN, &yes(true), &demo()).await.unwrap_err().message.contains("Commit something"));
    assert!(h.urls().is_empty());

    let failing = FakeRepo { push_fails: true, ..fresh() };
    let m = publish(&failing, &*h, TOKEN, &yes(true), &demo()).await.unwrap_err().message;
    assert!(m.contains("Created octo/demo") && m.contains("push failed") && m.contains("Publish Branch again"), "{m}");
}
