//! Handler-level tests through `Router::dispatch`: channel registration and permissions against channels.json,
//! request validation, NO_WORKSPACE, confirmation before destructive actions, and the token never reaching the UI.
mod common;
use common::*;
use orbyte_core::{Router, Services, CONTRACT_JSON};
use serde_json::{json, Value};
use std::sync::Arc;

fn router() -> Router {
    let mut r = Router::new();
    orbyte_git::register(&mut r);
    r
}

async fn call(r: &Router, s: &Arc<Services>, ch: &str, p: Value) -> Value {
    r.dispatch(s, ch, true, p).await
}

#[tokio::test]
async fn every_contract_channel_is_registered_with_its_permission() {
    let r = router();
    let contract: Value = serde_json::from_str(CONTRACT_JSON).unwrap();
    let mine: Vec<(String, String)> = contract["channels"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| (c["name"].as_str().unwrap().to_string(), c["perm"].as_str().unwrap().to_string()))
        .filter(|(n, _)| ["git:", "github:", "notion:"].iter().any(|p| n.starts_with(p)))
        .collect();
    assert_eq!(mine.len(), 45);
    assert_eq!(r.channels().count(), mine.len());
    let s = Services::for_tests();
    s.set_safe_mode(true);
    for (name, perm) in mine {
        assert!(r.has(&name), "{name} missing");
        let v = call(&r, &s, &name, Value::Null).await;
        assert_eq!(v["code"] == "SAFE_MODE", perm == "write", "{name}: {v}");
    }
}

#[tokio::test]
async fn validation_and_no_workspace() {
    let r = router();
    let s = Services::for_tests();
    assert_eq!(call(&r, &s, "git:status", json!({})).await["code"], "NO_WORKSPACE");
    assert_eq!(call(&r, &s, "git:stage", json!({ "paths": [] })).await["code"], "VALIDATION");
    assert_eq!(call(&r, &s, "git:commit", json!({ "message": "   " })).await["code"], "VALIDATION");
    assert_eq!(call(&r, &s, "git:checkout", json!({ "name": "-x" })).await["code"], "VALIDATION");
    assert_eq!(call(&r, &s, "git:log", json!({ "limit": 0 })).await["code"], "VALIDATION");
    assert_eq!(call(&r, &s, "git:stashPop", json!({ "index": 100 })).await["code"], "VALIDATION");
    assert_eq!(call(&r, &s, "git:resolveConflict", json!({ "path": "a", "side": "both" })).await["code"], "VALIDATION");
    assert_eq!(call(&r, &s, "github:openUrl", json!({ "url": "https://github.com.evil.io/me/proj/pull/3" })).await["code"], "VALIDATION");
    assert_eq!(call(&r, &s, "github:pulls", json!({ "page": 51 })).await["code"], "VALIDATION");
    assert_eq!(call(&r, &s, "notion:connect", json!({ "token": "has spaces in it, not a secret" })).await["code"], "VALIDATION");
    assert_eq!(call(&r, &s, "notion:sync", json!({ "todos": [{ "title": "ok", "done": false, "id": "t1" }] })).await["code"], "VALIDATION");
    assert_eq!(call(&r, &s, "notion:today", json!({ "date": "today" })).await["code"], "VALIDATION");
    assert_eq!(call(&r, &s, "github:publish", json!({ "name": "demo", "private": true })).await["code"], "NO_WORKSPACE");
    // Optional-only requests accept a missing payload.
    let t = temp();
    s.set_root("default", Some(t.path().to_path_buf()));
    assert_eq!(call(&r, &s, "git:log", Value::Null).await, json!({ "ok": true, "data": { "commits": [] } }));
    assert_eq!(call(&r, &s, "github:pulls", json!({ "projectId": "default" })).await["code"], "PERMISSION_DENIED");
}

#[tokio::test]
async fn status_and_per_project_roots() {
    let r = router();
    let s = Services::for_tests();
    let t = temp();
    init(t.path());
    std::fs::write(t.path().join("a.txt"), "x").unwrap();
    s.set_root("p1", Some(t.path().to_path_buf()));
    let v = call(&r, &s, "git:status", json!({ "projectId": "p1" })).await;
    assert_eq!(v, json!({ "ok": true, "data": { "isRepo": true, "branch": "main", "files": [{ "path": "a.txt", "index": "?", "worktree": "?" }] } }));
    assert_eq!(call(&r, &s, "git:status", json!({ "projectId": "p2" })).await["code"], "NO_WORKSPACE");
    let v = call(&r, &s, "git:info", json!({ "projectId": "p1" })).await;
    assert_eq!(v["data"]["hasCommits"], false);
    assert_eq!(v["data"]["upstream"], Value::Null);
}

#[tokio::test]
async fn discard_asks_first_and_trashes_untracked() {
    let r = router();
    let s = Services::for_tests();
    let t = temp();
    let repo = t.path();
    init(repo);
    commit_file(repo, "a.txt", "one\n", "first");
    s.set_root("default", Some(repo.to_path_buf()));
    std::fs::write(repo.join("a.txt"), "changed\n").unwrap();
    std::fs::write(repo.join("new.txt"), "x\n").unwrap();
    // No shell answer = "no": nothing is touched.
    let v = call(&r, &s, "git:discard", json!({ "paths": ["a.txt", "new.txt"] })).await;
    assert_eq!(v["data"], json!({ "ok": true, "discarded": 0, "cancelled": true }));
    assert_eq!(std::fs::read_to_string(repo.join("a.txt")).unwrap(), "changed\n");
    let shell = FakeShell::new(true);
    s.set_shell(shell.clone());
    let v = call(&r, &s, "git:discard", json!({ "paths": ["a.txt", "new.txt"] })).await;
    assert_eq!(v["data"], json!({ "ok": true, "discarded": 2, "cancelled": false }));
    assert_eq!(std::fs::read_to_string(repo.join("a.txt")).unwrap().replace('\r', ""), "one\n");
    assert!(!repo.join("new.txt").exists());
    assert_eq!(shell.asked.lock()[0]["message"], "Discard changes to 2 file(s)?");
    assert_eq!(call(&r, &s, "git:discard", json!({ "paths": ["../x"] })).await["code"], "PATH_REJECTED");
}

#[tokio::test]
async fn stash_drop_needs_a_yes() {
    let r = router();
    let s = Services::for_tests();
    let t = temp();
    let repo = t.path();
    init(repo);
    commit_file(repo, "a.txt", "one\n", "first");
    std::fs::write(repo.join("a.txt"), "two\n").unwrap();
    g(repo, &["stash", "push", "-q"]);
    s.set_root("default", Some(repo.to_path_buf()));
    assert_eq!(call(&r, &s, "git:stashDrop", json!({ "index": 0 })).await["data"], json!({ "ok": true, "cancelled": true }));
    assert_eq!(call(&r, &s, "git:stashList", Value::Null).await["data"]["stashes"].as_array().unwrap().len(), 1);
    s.set_shell(FakeShell::new(true));
    assert_eq!(call(&r, &s, "git:stashDrop", json!({ "index": 0 })).await["data"], json!({ "ok": true, "cancelled": false }));
    assert_eq!(call(&r, &s, "git:stashList", Value::Null).await["data"]["stashes"], json!([]));
}

#[tokio::test]
async fn github_open_url_and_status_never_carry_the_token() {
    let r = router();
    let s = Services::for_tests();
    let shell = FakeShell::new(true);
    s.set_shell(shell.clone());
    let v = call(&r, &s, "github:openUrl", json!({ "url": "https://github.com/me/proj/pull/3" })).await;
    assert_eq!(v, json!({ "ok": true, "data": { "ok": true } }));
    assert_eq!(*shell.opened.lock(), vec!["https://github.com/me/proj/pull/3".to_string()]);
    let tok = "gho_cccccccccccccccccccccccccccccccccccc";
    s.secrets.set(orbyte_git::github::auth::TOKEN_SECRET, tok).unwrap();
    s.secrets.set("github-login", "octo").unwrap();
    let v = call(&r, &s, "github:status", Value::Null).await;
    assert_eq!(v["data"], json!({ "configured": false, "phase": "signedIn", "login": "octo", "userCode": null, "verificationUri": null, "error": null }));
    assert!(!v.to_string().contains(tok));
    assert_eq!(call(&r, &s, "github:clone", json!({ "url": "https://evil.example/a/b" })).await["code"], "VALIDATION");
    // Picker cancelled (FakeShell has no folder): nothing is cloned.
    assert_eq!(call(&r, &s, "github:clone", json!({ "url": "https://github.com/o/r" })).await["data"], json!({ "ok": true, "cancelled": true, "path": null }));
}

#[tokio::test]
async fn publish_check_through_the_router() {
    let r = router();
    let s = Services::for_tests();
    let t = temp();
    let repo = t.path().join("My Project!");
    init(&repo);
    commit_file(&repo, "a.txt", "one\n", "first");
    s.set_root("default", Some(repo.clone()));
    let v = call(&r, &s, "github:publishCheck", Value::Null).await;
    assert_eq!(v["data"], json!({ "login": null, "defaultName": "My-Project", "hasOrigin": false, "hasCommits": true, "warnings": [] }));
}
