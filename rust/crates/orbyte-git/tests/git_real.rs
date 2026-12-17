//! Ports of tests/integration/git*.test.ts: status/diff, G1 (branches, sync, discard, amend, undo), G3 (preflight,
//! remotes, token helper), G4 (history, stash, conflicts, clone guards), GitLens blame and Git Graph.
//! Real git against throwaway repos and a local bare remote. No network.
mod common;
use common::*;
use orbyte_core::ErrorCode;
use orbyte_git::git::{clone_repo, token_helper, Git, GitFileStatus, TOKEN_ENV};
use std::process::Command;

fn f(p: &str, i: &str, w: &str) -> GitFileStatus {
    GitFileStatus { path: p.into(), index: i.into(), worktree: w.into() }
}

// ---------------------------------------------------------------- git.test.ts

#[tokio::test]
async fn reports_not_a_repo_without_throwing() {
    let t = temp();
    let s = Git::new(t.path()).status().await.unwrap();
    assert!(!s.is_repo && s.branch.is_none() && s.files.is_empty());
}

#[tokio::test]
async fn shows_modified_file_and_diff() {
    let t = temp();
    let repo = t.path();
    init(repo);
    commit_file(repo, "a.txt", "one\n", "init");
    std::fs::write(repo.join("a.txt"), "one\ntwo\n").unwrap();
    std::fs::write(repo.join("b.txt"), "new\n").unwrap();
    let git = Git::new(repo);
    let s = git.status().await.unwrap();
    assert_eq!(s.branch.as_deref(), Some("main"));
    assert_eq!(s.files, vec![f("a.txt", ".", "M"), f("b.txt", "?", "?")]);
    let d = git.diff("a.txt", false).await.unwrap();
    assert!(d.diff.contains("+two"));
    assert!(!d.truncated);
}

#[tokio::test]
async fn hostile_repo_config_does_not_run_and_pathspec_magic_is_rejected() {
    let t = temp();
    let repo = t.path();
    init(repo);
    commit_file(repo, "a.txt", "one\n", "init");
    let marker = repo.join("PWNED");
    let m = marker.to_string_lossy().replace('\\', "/");
    let hook = if cfg!(windows) { format!("cmd /c echo x > \"{m}\"") } else { format!("touch '{m}'") };
    g(repo, &["config", "core.fsmonitor", &hook]);
    g(repo, &["config", "diff.external", &hook]);
    std::fs::write(repo.join(".gitattributes"), "*.txt diff=evil\n").unwrap();
    g(repo, &["config", "diff.evil.textconv", &hook]);
    std::fs::write(repo.join("a.txt"), "one\ntwo\n").unwrap();
    let git = Git::new(repo);
    git.status().await.unwrap();
    let d = git.diff("a.txt", false).await.unwrap();
    assert!(d.diff.contains("+two"));
    assert!(!marker.exists());
    for bad in ["*.txt", ":(glob)*", "../x"] {
        assert_eq!(git.diff(bad, false).await.unwrap_err().code, ErrorCode::PathRejected);
    }
}

#[tokio::test]
async fn scopes_status_to_a_subfolder() {
    let t = temp();
    let repo = t.path();
    init(repo);
    std::fs::create_dir(repo.join("sub")).unwrap();
    std::fs::write(repo.join("sub").join("in.txt"), "x").unwrap();
    std::fs::write(repo.join("out.txt"), "x").unwrap();
    assert_eq!(Git::new(repo.join("sub")).status().await.unwrap().files, vec![f("in.txt", "?", "?")]);
}

#[tokio::test]
async fn reports_a_missing_git_binary() {
    let t = temp();
    assert_eq!(Git::with_git(t.path(), None).status().await.unwrap_err().code, ErrorCode::GitUnavailable);
}

// ---------------------------------------------------------------- git-g1.test.ts

struct G1 {
    _t: tempfile::TempDir,
    base: std::path::PathBuf,
    repo: std::path::PathBuf,
    bare: std::path::PathBuf,
}

fn g1() -> G1 {
    let t = temp();
    let base = t.path().to_path_buf();
    let repo = base.join("repo");
    let bare = base.join("remote.git");
    init(&repo);
    identity(&repo);
    init_bare(&bare);
    commit_file(&repo, "a.txt", "one\n", "first");
    G1 { _t: t, base, repo, bare }
}

#[tokio::test]
async fn info_branches_switch_and_create() {
    let e = g1();
    let git = Git::new(&e.repo);
    let i = git.info().await.unwrap();
    assert!(i.is_repo && i.has_commits && i.remotes.is_empty() && i.ahead == 0 && i.behind == 0);
    assert_eq!(i.branch.as_deref(), Some("main"));
    git.create_branch("feature/x").await.unwrap();
    assert_eq!(git.info().await.unwrap().branch.as_deref(), Some("feature/x"));
    let b: Vec<(String, bool)> = git.branches().await.unwrap().into_iter().map(|b| (b.name, b.current)).collect();
    assert_eq!(b, vec![("feature/x".into(), true), ("main".into(), false)]);
    git.checkout("main").await.unwrap();
    assert_eq!(git.info().await.unwrap().branch.as_deref(), Some("main"));
}

#[tokio::test]
async fn rejects_option_looking_and_malformed_branch_names() {
    let e = g1();
    let git = Git::new(&e.repo);
    assert!(git.create_branch("--detach").await.is_err());
    assert!(git.create_branch("a..b").await.is_err());
    assert!(git.checkout("nope").await.is_err());
}

#[tokio::test]
async fn discards_tracked_changes_and_reports_untracked() {
    let e = g1();
    let git = Git::new(&e.repo);
    std::fs::write(e.repo.join("a.txt"), "changed\n").unwrap();
    std::fs::write(e.repo.join("new.txt"), "x\n").unwrap();
    let r = git.discard(&["a.txt".into(), "new.txt".into()]).await.unwrap();
    assert_eq!(r.restored, 1);
    assert_eq!(r.untracked, vec!["new.txt".to_string()]);
    assert_eq!(std::fs::read_to_string(e.repo.join("a.txt")).unwrap().replace('\r', ""), "one\n");
    assert_eq!(std::fs::read_to_string(e.repo.join("new.txt")).unwrap(), "x\n");
}

#[tokio::test]
async fn amends_and_undoes_a_commit_keeping_changes_staged() {
    let e = g1();
    let git = Git::new(&e.repo);
    git.amend(Some("renamed")).await.unwrap();
    assert_eq!(g(&e.repo, &["log", "-1", "--format=%s"]).trim(), "renamed");
    std::fs::write(e.repo.join("b.txt"), "b\n").unwrap();
    git.stage(&["b.txt".into()]).await.unwrap();
    // A commit needs an identity; the repo has none configured globally in CI, so set it locally.
    g(&e.repo, &["config", "user.name", "T"]);
    g(&e.repo, &["config", "user.email", "t@example.invalid"]);
    git.commit("second").await.unwrap();
    git.undo_last_commit().await.unwrap();
    assert_eq!(g(&e.repo, &["log", "-1", "--format=%s"]).trim(), "renamed");
    assert_eq!(g(&e.repo, &["diff", "--cached", "--name-only"]).trim(), "b.txt");
}

#[tokio::test]
async fn undoes_a_root_commit() {
    let e = g1();
    let solo = e.base.join("solo");
    init(&solo);
    commit_file(&solo, "f.txt", "f\n", "root");
    let git = Git::new(&solo);
    git.undo_last_commit().await.unwrap();
    assert!(!git.info().await.unwrap().has_commits);
    assert_eq!(g(&solo, &["diff", "--cached", "--name-only"]).trim(), "f.txt");
}

fn identity(repo: &std::path::Path) {
    g(repo, &["config", "user.name", "T"]);
    g(repo, &["config", "user.email", "t@example.invalid"]);
    g(repo, &["config", "commit.gpgsign", "false"]);
}

#[tokio::test]
async fn push_needs_a_remote_then_sets_upstream_and_tracks_ahead() {
    let e = g1();
    identity(&e.repo);
    let git = Git::new(&e.repo);
    assert!(git.push(None).await.unwrap_err().message.contains("No remote"));
    g(&e.repo, &["remote", "add", "origin", &e.bare.to_string_lossy()]);
    git.push(None).await.unwrap();
    let i = git.info().await.unwrap();
    assert_eq!((i.upstream.as_deref(), i.ahead, i.behind), (Some("origin/main"), 0, 0));
    assert_eq!(i.remotes.len(), 1);
    assert_eq!(i.remotes[0].name, "origin");
    std::fs::write(e.repo.join("b.txt"), "b\n").unwrap();
    git.stage(&["b.txt".into()]).await.unwrap();
    git.commit("second").await.unwrap();
    assert_eq!(git.info().await.unwrap().ahead, 1);
    git.push(None).await.unwrap();
    assert_eq!(git.info().await.unwrap().ahead, 0);
}

#[tokio::test]
async fn fetch_and_pull_fast_forward_and_diverged_fails_without_merging() {
    let e = g1();
    let git = Git::new(&e.repo);
    g(&e.repo, &["remote", "add", "origin", &e.bare.to_string_lossy()]);
    git.push(None).await.unwrap();
    let other = e.base.join("other");
    let o = Command::new(git_bin()).args(["clone", "-q"]).arg(&e.bare).arg(&other).output().unwrap();
    assert!(o.status.success());
    commit_file(&other, "c.txt", "c\n", "remote change");
    g(&other, &["push", "-q"]);

    git.fetch().await.unwrap();
    let i = git.info().await.unwrap();
    assert_eq!((i.behind, i.ahead), (1, 0));
    git.pull().await.unwrap();
    let i = git.info().await.unwrap();
    assert_eq!((i.behind, i.ahead), (0, 0));

    commit_file(&e.repo, "local.txt", "l\n", "local");
    commit_file(&other, "d.txt", "d\n", "remote 2");
    g(&other, &["push", "-q"]);
    git.fetch().await.unwrap();
    let head = g(&e.repo, &["rev-parse", "HEAD"]);
    assert!(git.pull().await.is_err());
    assert_eq!(g(&e.repo, &["rev-parse", "HEAD"]), head);
    assert!(git.push(None).await.is_err());
}

// ---------------------------------------------------------------- git-g3.test.ts

#[tokio::test]
async fn preflight_reports_tracked_secrets_and_dependencies() {
    let e = g1();
    let git = Git::new(&e.repo);
    assert!(git.preflight().await.unwrap().is_empty());
    std::fs::create_dir_all(e.repo.join("node_modules").join("dep")).unwrap();
    std::fs::write(e.repo.join("node_modules").join("dep").join("i.js"), "x").unwrap();
    std::fs::write(e.repo.join(".env"), "A=1").unwrap();
    g(&e.repo, &["add", "-f", "."]);
    let w: Vec<(String, String)> = git.preflight().await.unwrap().into_iter().map(|w| (w.kind, w.path)).collect();
    assert!(w.contains(&("node_modules".into(), "node_modules".into())));
    assert!(w.contains(&("env".into(), ".env".into())));
}

#[tokio::test]
async fn add_remote_only_github_and_never_overwrites() {
    let e = g1();
    let git = Git::new(&e.repo);
    git.add_remote("origin", "https://github.com/octo/demo.git").await.unwrap();
    let r = git.remotes().await.unwrap();
    assert_eq!((r[0].name.as_str(), r[0].url.as_str()), ("origin", "https://github.com/octo/demo.git"));
    assert!(git.add_remote("origin", "https://github.com/octo/other.git").await.unwrap_err().message.contains("already exists"));
    assert_eq!(git.remotes().await.unwrap()[0].url, "https://github.com/octo/demo.git");
    assert!(git.add_remote("up", "https://evil.example/octo/demo.git").await.unwrap_err().message.contains("github.com"));
    assert!(git.add_remote("up", "ext::sh -c id").await.is_err());
    assert!(git.add_remote("--bad", "https://github.com/octo/demo.git").await.unwrap_err().message.contains("Invalid remote name"));
}

const TOKEN: &str = "gho_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

#[tokio::test]
async fn push_with_token_keeps_it_out_of_config_and_argv() {
    let e = g1();
    g(&e.repo, &["remote", "add", "origin", &e.bare.to_string_lossy()]);
    let git = Git::new(&e.repo);
    git.push(Some(TOKEN)).await.unwrap();
    assert_eq!(g(&e.bare, &["rev-parse", "main"]).trim(), g(&e.repo, &["rev-parse", "main"]).trim());
    assert!(!std::fs::read_to_string(e.repo.join(".git").join("config")).unwrap().contains(TOKEN));
    let j = token_helper().join(" ");
    assert!(!j.contains(TOKEN));
    assert!(j.contains(&format!("${TOKEN_ENV}")));
}

#[test]
fn token_helper_supplies_the_env_token_for_github_only() {
    let fill = |host: &str| {
        use std::io::Write;
        let mut c = Command::new(git_bin());
        c.args(["-c", "core.hooksPath="]).args(token_helper()).args(["credential", "fill"]);
        c.env("GIT_TERMINAL_PROMPT", "0").env(TOKEN_ENV, TOKEN);
        c.stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
        let mut ch = c.spawn().unwrap();
        ch.stdin.take().unwrap().write_all(format!("protocol=https\nhost={host}\npath=octo/demo.git\n\n").as_bytes()).unwrap();
        let o = ch.wait_with_output().unwrap();
        (o.status.success(), String::from_utf8_lossy(&o.stdout).into_owned())
    };
    let (ok, out) = fill("github.com");
    assert!(ok);
    assert!(out.contains("username=x-access-token"));
    assert!(out.contains(&format!("password={TOKEN}")));
    assert!(!fill("evil.example").0); // no helper for other hosts: git would prompt, which is disabled
}

// ---------------------------------------------------------------- git-g4.test.ts

fn g4() -> (tempfile::TempDir, std::path::PathBuf) {
    let t = temp();
    let repo = t.path().join("repo");
    init(&repo);
    identity(&repo);
    (t, repo)
}

#[tokio::test]
async fn history_is_newest_first() {
    let (_t, repo) = g4();
    let git = Git::new(&repo);
    assert!(git.log(None).await.unwrap().is_empty());
    commit_file(&repo, "a.txt", "one\n", "first");
    commit_file(&repo, "a.txt", "two\n", "second; with \"quotes\"");
    let l = git.log(None).await.unwrap();
    assert_eq!(l.iter().map(|c| c.subject.as_str()).collect::<Vec<_>>(), vec!["second; with \"quotes\"", "first"]);
    assert_eq!(l[0].author, "T");
    assert_eq!(l[0].hash.len(), 40);
    assert_eq!(git.log(Some(1)).await.unwrap().len(), 1);
}

#[tokio::test]
async fn show_patch_and_rejects_non_hex() {
    let (_t, repo) = g4();
    let git = Git::new(&repo);
    commit_file(&repo, "a.txt", "one\n", "first");
    let d = git.show(&git.log(None).await.unwrap()[0].hash).await.unwrap();
    assert!(d.diff.contains("+one"));
    assert!(!d.truncated);
    assert!(git.show("--output=x").await.unwrap_err().message.contains("Invalid commit id"));
    assert!(git.show("HEAD").await.unwrap_err().message.contains("Invalid commit id"));
}

#[tokio::test]
async fn stash_push_list_pop_drop() {
    let (_t, repo) = g4();
    let git = Git::new(&repo);
    commit_file(&repo, "a.txt", "one\n", "first");
    std::fs::write(repo.join("a.txt"), "changed\n").unwrap();
    std::fs::write(repo.join("new.txt"), "n\n").unwrap();
    git.stash_push(Some("wip")).await.unwrap();
    assert_eq!(std::fs::read_to_string(repo.join("a.txt")).unwrap(), "one\n");
    assert!(!repo.join("new.txt").exists());
    let list = git.stash_list().await.unwrap();
    assert_eq!(list.len(), 1);
    assert!(list[0].message.contains("wip"));
    git.stash_pop(0).await.unwrap();
    assert_eq!(std::fs::read_to_string(repo.join("a.txt")).unwrap(), "changed\n");
    assert!(repo.join("new.txt").exists());
    assert!(git.stash_list().await.unwrap().is_empty());
    std::fs::write(repo.join("a.txt"), "again\n").unwrap();
    git.stash_push(None).await.unwrap();
    git.stash_drop(0).await.unwrap();
    assert!(git.stash_list().await.unwrap().is_empty());
    assert!(git.stash_pop(-1).await.unwrap_err().message.contains("Invalid stash index"));
}

fn make_conflict(repo: &std::path::Path) {
    commit_file(repo, "c.txt", "base\n", "base");
    g(repo, &["switch", "-q", "-c", "feature"]);
    commit_file(repo, "c.txt", "theirs\n", "feature change");
    g(repo, &["switch", "-q", "main"]);
    commit_file(repo, "c.txt", "ours\n", "main change");
    let _ = try_g(repo, &["merge", "feature"]); // conflict expected
}

#[tokio::test]
async fn resolves_a_conflict_with_theirs() {
    let (_t, repo) = g4();
    let git = Git::new(&repo);
    make_conflict(&repo);
    assert!(git.status().await.unwrap().files.contains(&f("c.txt", "U", "U")));
    git.resolve_conflict("c.txt", "theirs").await.unwrap();
    assert_eq!(std::fs::read_to_string(repo.join("c.txt")).unwrap(), "theirs\n");
    assert!(git.status().await.unwrap().files.contains(&f("c.txt", "M", ".")));
}

#[tokio::test]
async fn refuses_a_file_without_conflict_and_traversal() {
    let (_t, repo) = g4();
    let git = Git::new(&repo);
    make_conflict(&repo);
    std::fs::write(repo.join("plain.txt"), "p\n").unwrap();
    assert!(git.resolve_conflict("plain.txt", "ours").await.unwrap_err().message.contains("no merge conflict"));
    assert!(git.resolve_conflict("../x", "ours").await.is_err());
}

#[tokio::test]
async fn clone_guards_run_before_git() {
    let (t, repo) = g4();
    let x = t.path().join("x");
    for bad in ["https://evil.example/a/b", "ext::sh -c id", "file:///etc"] {
        assert!(clone_repo(bad, &x, None, Some(git_bin())).await.unwrap_err().message.contains("github.com"));
    }
    assert!(clone_repo("https://github.com/o/r", &repo, None, Some(git_bin())).await.unwrap_err().message.contains("already exists"));
}

// ---------------------------------------------------------------- git-extensions.test.ts

#[tokio::test]
async fn blames_lines_and_graphs_a_merge() {
    let t = temp();
    let repo = t.path().join("r");
    init(&repo);
    g(&repo, &["config", "user.name", "Ada"]);
    g(&repo, &["config", "user.email", "a@example.invalid"]);
    std::fs::write(repo.join("a.txt"), "one\n").unwrap();
    let ada = |a: &[&str]| {
        let mut v = vec!["-c", "user.name=Ada"];
        v.extend_from_slice(a);
        g(&repo, &v)
    };
    ada(&["add", "."]);
    ada(&["commit", "-q", "-m", "First line"]);
    ada(&["checkout", "-q", "-b", "feature"]);
    std::fs::write(repo.join("b.txt"), "b\n").unwrap();
    ada(&["add", "."]);
    ada(&["commit", "-q", "-m", "Feature work"]);
    ada(&["checkout", "-q", "main"]);
    std::fs::write(repo.join("a.txt"), "one\ntwo\n").unwrap();
    ada(&["commit", "-q", "-am", "Second line"]);
    ada(&["merge", "-q", "--no-ff", "-m", "Merge feature", "feature"]);
    std::fs::write(repo.join("a.txt"), "one\ntwo\nthree\n").unwrap();

    let git = Git::new(&repo);
    let b1 = git.blame("a.txt", 1).await.unwrap().unwrap();
    assert_eq!((b1.author.as_str(), b1.summary.as_str(), b1.uncommitted), ("Ada", "First line", false));
    assert_eq!(git.blame("a.txt", 2).await.unwrap().unwrap().summary, "Second line");
    assert!(git.blame("a.txt", 3).await.unwrap().unwrap().uncommitted);
    assert_eq!(git.blame("missing.txt", 1).await.unwrap(), None);
    assert!(git.blame("../x", 1).await.is_err());

    let graph = git.graph(None).await.unwrap();
    let subjects: Vec<&str> = graph.iter().map(|c| c.subject.as_str()).collect();
    for s in ["Merge feature", "Feature work", "Second line", "First line"] {
        assert!(subjects.contains(&s));
    }
    assert_eq!(graph[0].parents.len(), 2);
    assert!(graph[0].refs.contains(&"HEAD → main".to_string()));
}

#[tokio::test]
async fn log_since_default_lists_only_this_branchs_commits() {
    let t = temp();
    let repo = t.path();
    init(repo);
    commit_file(repo, "a.txt", "one\n", "init");
    let git = Git::new(repo);
    assert!(git.log_since_default(None).await.unwrap().is_empty(), "no origin refs: nothing");
    let ok = Command::new("git").args(["update-ref", "refs/remotes/origin/main", "HEAD"]).current_dir(repo).status().unwrap();
    assert!(ok.success());
    commit_file(repo, "b.txt", "two\n", "add b");
    commit_file(repo, "c.txt", "three\n", "add c");
    let subjects: Vec<String> = git.log_since_default(None).await.unwrap().into_iter().map(|c| c.subject).collect();
    assert_eq!(subjects, vec!["add c", "add b"]);
}
