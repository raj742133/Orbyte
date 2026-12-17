//! Git worktrees for mission workers. A worktree isolates CHANGES for review; it is not a security sandbox. Worktrees
//! live outside the primary checkout. Hooks are disabled for git operations here: repo hooks are untrusted code.
use super::dag::paths_overlap;
use super::plan::ID;
use crate::scm_draft::git_env;
use async_trait::async_trait;
use once_cell::sync::Lazy;
use orbyte_core::process::{run, which, RunOpts};
use orbyte_core::{AppError, AppResult, ErrorCode};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::Duration;

#[derive(Debug, Clone, PartialEq)]
/// The project's `node_modules`, linked into a step's worktree while its checks run (a worktree holds tracked files
/// only, so `npm run test` there would find no dependencies). Dropping it removes the link and never the target:
/// only a link (junction/symlink) is ever removed.
pub struct DepsLink(Option<PathBuf>);
impl DepsLink {
    pub fn linked(&self) -> bool {
        self.0.is_some()
    }
}
impl Drop for DepsLink {
    fn drop(&mut self) {
        if let Some(p) = self.0.take() {
            unlink_dir_link(&p);
        }
    }
}
/// Removes `p` only if it is a link (a junction counts); a real folder is left alone.
pub fn unlink_dir_link(p: &Path) {
    if std::fs::symlink_metadata(p).map(|m| m.file_type().is_symlink()).unwrap_or(false) {
        let _ = std::fs::remove_dir(p).or_else(|_| std::fs::remove_file(p));
    }
}
/// Links `<repo>/node_modules` into `<tree>/node_modules` when the project has one and the worktree does not.
pub async fn link_node_modules(repo_root: &Path, tree: &Path) -> DepsLink {
    let (target, link) = (repo_root.join("node_modules"), tree.join("node_modules"));
    if !target.is_dir() || std::fs::symlink_metadata(&link).is_ok() {
        return DepsLink(None);
    }
    #[cfg(windows)]
    let ok = {
        // A junction needs no admin rights or Developer Mode (a symlink would).
        let args = ["/c".to_string(), "mklink".into(), "/J".into(), link.display().to_string(), target.display().to_string()];
        run("cmd", &args, &RunOpts { timeout: Duration::from_secs(20), ..Default::default() }, None).await.map(|r| r.code == Some(0)).unwrap_or(false)
    };
    #[cfg(not(windows))]
    let ok = std::os::unix::fs::symlink(&target, &link).is_ok();
    DepsLink(ok.then_some(link))
}

pub struct Preflight {
    pub is_repo: bool,
    pub has_commit: bool,
    /// Dirty or untracked files in the primary checkout. A worktree starts from HEAD, so these are NOT in the copy.
    pub primary_dirty: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct WorkerTree {
    pub mission_id: String,
    pub node_id: String,
    pub path: String,
    pub branch: String,
    pub base_sha: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(untagged)]
pub enum MergeResult {
    Merged { merged: bool },
    Refused { merged: bool, reason: &'static str, files: Vec<String> },
}
impl MergeResult {
    pub fn ok() -> Self {
        MergeResult::Merged { merged: true }
    }
    pub fn refused(reason: &'static str, files: Vec<String>) -> Self {
        MergeResult::Refused { merged: false, reason, files }
    }
    pub fn is_merged(&self) -> bool {
        matches!(self, MergeResult::Merged { .. })
    }
}

#[async_trait]
pub trait WorktreeManager: Send + Sync {
    async fn preflight(&self) -> AppResult<Preflight>;
    async fn create(&self, mission_id: &str, node_id: &str) -> AppResult<WorkerTree>;
    /// Paths changed in the worktree relative to its base (committed, staged, unstaged and untracked).
    async fn changed_files(&self, t: &WorkerTree) -> AppResult<Vec<String>>;
    async fn remove(&self, t: &WorkerTree) -> AppResult<()>;
    /// Worktrees of this manager still on disk (after a crash).
    async fn leftovers(&self) -> Vec<WorkerTree>;
    /// Unified diff of everything the worker changed against its base (capped). Stages files in the WORKTREE only.
    async fn diff(&self, t: &WorkerTree) -> AppResult<(String, bool)>;
    /// Commits the worker's changes on its own branch. False when there was nothing to commit.
    async fn commit_all(&self, t: &WorkerTree, message: &str) -> AppResult<bool>;
    /// Merges the worker branch into the primary checkout WITHOUT committing. Refuses on local edits to the same files;
    /// on conflict the merge is aborted and nothing changes.
    async fn merge_into_primary(&self, t: &WorkerTree, changed: &[String]) -> AppResult<MergeResult>;
}

const DIFF_CAP: usize = 400_000;

pub struct GitWorktrees {
    repo_root: PathBuf,
    base_dir: PathBuf,
    git_path: Option<PathBuf>,
}

fn key(p: &Path) -> String {
    let s = p.to_string_lossy().replace('\\', "/");
    let s = s.trim_end_matches('/').to_string();
    if cfg!(windows) {
        s.to_lowercase()
    } else {
        s
    }
}

impl GitWorktrees {
    pub fn new(repo_root: PathBuf, base_dir: PathBuf) -> Self {
        Self::with_git(repo_root, base_dir, which("git"))
    }
    pub fn with_git(repo_root: PathBuf, base_dir: PathBuf, git_path: Option<PathBuf>) -> Self {
        // The base folder is compared with the paths git reports, so use its real path when it exists.
        let base_dir = crate::ws::canonical(&base_dir).unwrap_or(base_dir);
        Self { repo_root, base_dir, git_path }
    }

    async fn git(&self, cwd: &Path, args: &[&str]) -> AppResult<orbyte_core::process::RunOutput> {
        let g = self.git_path.as_ref().ok_or_else(|| AppError::new(ErrorCode::GitUnavailable, "Git was not found on PATH"))?;
        let no_hooks = std::env::temp_dir().join("orbyte-no-git-hooks");
        let mut all: Vec<String> = ["--no-pager", "-c", "core.fsmonitor=false", "-c", "core.quotepath=off", "-c", "diff.external=", "-c"].iter().map(|s| s.to_string()).collect();
        all.push(format!("core.hooksPath={}", no_hooks.display()));
        all.extend(["-c".into(), "color.ui=false".into(), "-C".into(), cwd.display().to_string()]);
        all.extend(args.iter().map(|s| s.to_string()));
        let opts = RunOpts { env: git_env(), timeout: Duration::from_secs(60), max_output: 8 * 1024 * 1024, ..Default::default() };
        run(&g.to_string_lossy(), all, &opts, None).await.map_err(AppError::internal)
    }

    async fn must(&self, cwd: &Path, args: &[&str], what: &str) -> AppResult<String> {
        let r = self.git(cwd, args).await?;
        if r.code != Some(0) {
            let text = if r.stderr.trim().is_empty() { &r.stdout } else { &r.stderr };
            let first = text.trim().lines().next().unwrap_or("failed");
            return Err(AppError::new(ErrorCode::Internal, format!("{what}: {}", crate::clip_chars(first, 300))));
        }
        Ok(r.stdout)
    }

    fn under_base(&self, p: &str) -> bool {
        let (b, x) = (key(&self.base_dir), key(Path::new(p)));
        x.len() > b.len() + 1 && x.starts_with(&format!("{b}/"))
    }
    fn not_ours() -> AppError {
        AppError::path_rejected("Not a mission worktree")
    }
    fn dir_of(&self, m: &str, n: &str) -> PathBuf {
        self.base_dir.join(m).join(n)
    }
}

fn branch_of(m: &str, n: &str) -> String {
    format!("orbyte/{m}/{n}")
}

fn nul_list(s: &str) -> Vec<String> {
    s.split('\0').filter(|x| !x.is_empty()).map(str::to_string).collect()
}

#[async_trait]
impl WorktreeManager for GitWorktrees {
    async fn preflight(&self) -> AppResult<Preflight> {
        let top = self.git(&self.repo_root, &["rev-parse", "--show-toplevel"]).await?;
        if top.code != Some(0) {
            return Ok(Preflight { is_repo: false, has_commit: false, primary_dirty: vec![] });
        }
        let head = self.git(&self.repo_root, &["rev-parse", "--verify", "HEAD"]).await?;
        let st = self.git(&self.repo_root, &["status", "--porcelain=v1", "-z", "--untracked-files=all"]).await?;
        let primary_dirty = nul_list(&st.stdout).into_iter().map(|l| l.get(3..).unwrap_or("").to_string()).take(200).collect();
        Ok(Preflight { is_repo: true, has_commit: head.code == Some(0), primary_dirty })
    }

    async fn create(&self, mission_id: &str, node_id: &str) -> AppResult<WorkerTree> {
        if !ID.is_match(mission_id) || !ID.is_match(node_id) {
            return Err(crate::validation("Invalid mission or node id"));
        }
        let pf = self.preflight().await?;
        if !pf.is_repo {
            return Err(crate::validation("Missions need a git repository."));
        }
        if !pf.has_commit {
            return Err(crate::validation("Missions need at least one commit."));
        }
        // The worktree must not live inside the primary checkout.
        let repo_real = crate::ws::canonical(&self.repo_root)?;
        std::fs::create_dir_all(&self.base_dir)?;
        let base_real = crate::ws::canonical(&self.base_dir)?;
        let (r, b) = (key(&repo_real), key(&base_real));
        if b == r || b.starts_with(&format!("{r}/")) {
            return Err(crate::validation("The worktree folder must be outside the project."));
        }
        let path = self.dir_of(mission_id, node_id);
        let branch = branch_of(mission_id, node_id);
        std::fs::create_dir_all(self.base_dir.join(mission_id))?;
        let base_sha = self.must(&self.repo_root, &["rev-parse", "HEAD"], "rev-parse").await?.trim().to_string();
        let p = path.display().to_string();
        self.must(&self.repo_root, &["worktree", "add", "-b", &branch, &p, &base_sha], "worktree add").await?;
        Ok(WorkerTree { mission_id: mission_id.into(), node_id: node_id.into(), path: p, branch, base_sha })
    }

    async fn changed_files(&self, t: &WorkerTree) -> AppResult<Vec<String>> {
        if !self.under_base(&t.path) {
            return Err(Self::not_ours());
        }
        let cwd = Path::new(&t.path);
        let mut out = std::collections::BTreeSet::new();
        out.extend(nul_list(&self.must(cwd, &["diff", "--name-only", "-z", &t.base_sha, "HEAD"], "diff").await?));
        let recs = nul_list(&self.must(cwd, &["status", "--porcelain=v1", "-z", "--untracked-files=all"], "status").await?);
        let mut i = 0;
        while i < recs.len() {
            let r = &recs[i];
            out.insert(r.get(3..).unwrap_or("").to_string());
            if r.starts_with('R') || r.starts_with('C') {
                i += 1; // the original path is its own record
            }
            i += 1;
        }
        Ok(out.into_iter().collect())
    }

    async fn remove(&self, t: &WorkerTree) -> AppResult<()> {
        if !self.under_base(&t.path) {
            return Err(AppError::path_rejected("Refusing to remove a folder outside the mission area"));
        }
        unlink_dir_link(&Path::new(&t.path).join("node_modules"));
        self.git(&self.repo_root, &["worktree", "remove", "--force", &t.path]).await?;
        self.git(&self.repo_root, &["worktree", "prune"]).await?;
        self.git(&self.repo_root, &["branch", "-D", &t.branch]).await?;
        Ok(())
    }

    async fn diff(&self, t: &WorkerTree) -> AppResult<(String, bool)> {
        if !self.under_base(&t.path) {
            return Err(Self::not_ours());
        }
        let cwd = Path::new(&t.path);
        self.must(cwd, &["add", "-A"], "stage").await?;
        let out = self.must(cwd, &["diff", "--cached", "--no-ext-diff", "--no-textconv", &t.base_sha], "diff").await?;
        if out.len() > DIFF_CAP {
            let mut cut = DIFF_CAP;
            while !out.is_char_boundary(cut) {
                cut -= 1;
            }
            return Ok((out[..cut].to_string(), true));
        }
        Ok((out, false))
    }

    async fn commit_all(&self, t: &WorkerTree, message: &str) -> AppResult<bool> {
        if !self.under_base(&t.path) {
            return Err(Self::not_ours());
        }
        let cwd = Path::new(&t.path);
        self.must(cwd, &["add", "-A"], "stage").await?;
        if self.must(cwd, &["status", "--porcelain=v1"], "status").await?.trim().is_empty() {
            return Ok(false);
        }
        self.must(cwd, &["-c", "user.name=Orbyte mission", "-c", "user.email=mission@orbyte.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "--no-verify", "-m", message], "commit").await?;
        Ok(true)
    }

    async fn merge_into_primary(&self, t: &WorkerTree, changed: &[String]) -> AppResult<MergeResult> {
        if !self.under_base(&t.path) {
            return Err(Self::not_ours());
        }
        let root = &self.repo_root;
        let pf = self.preflight().await?;
        let dirty: Vec<String> = pf.primary_dirty.into_iter().filter(|f| changed.contains(f)).collect();
        if !dirty.is_empty() {
            return Ok(MergeResult::refused("dirty", dirty));
        }
        // The step's own changes, read from its branch.
        let recs = nul_list(&self.must(root, &["diff", "--name-status", "-z", "--no-renames", &t.base_sha, &t.branch], "diff").await?);
        let delta: Vec<(String, bool)> = recs.chunks(2).filter(|c| c.len() == 2).map(|c| (c[1].clone(), c[0].starts_with('D'))).collect();
        if delta.is_empty() {
            return Ok(MergeResult::refused("empty", vec![]));
        }
        let head = self.must(root, &["rev-parse", "HEAD"], "rev-parse").await?.trim().to_string();
        let moved: Vec<String> = if head == t.base_sha { vec![] } else { nul_list(&self.must(root, &["diff", "--name-only", "-z", "--no-renames", &t.base_sha, &head], "diff").await?) };
        let overlap: Vec<String> = delta.iter().map(|d| d.0.clone()).filter(|p| moved.contains(p)).collect();
        if overlap.is_empty() {
            // None of these files changed in the checkout since the step started: take the step's version directly. This
            // leaves no merge in progress, so a second step can be merged before the first is committed.
            let keep: Vec<&str> = delta.iter().filter(|d| !d.1).map(|d| d.0.as_str()).collect();
            let gone: Vec<&str> = delta.iter().filter(|d| d.1).map(|d| d.0.as_str()).collect();
            for chunk in keep.chunks(100) {
                let mut a = vec!["checkout", t.branch.as_str(), "--"];
                a.extend(chunk);
                self.must(root, &a, "checkout").await?;
            }
            for chunk in gone.chunks(100) {
                let mut a = vec!["rm", "-q", "--"];
                a.extend(chunk);
                self.must(root, &a, "rm").await?;
            }
            return Ok(MergeResult::ok());
        }
        // The checkout changed the same files: a real merge is needed, refused while an earlier merge is uncommitted.
        let in_merge = self.git(root, &["rev-parse", "-q", "--verify", "MERGE_HEAD"]).await?.code == Some(0);
        let staged = self.git(root, &["diff", "--cached", "--quiet"]).await?.code != Some(0);
        if in_merge || staged {
            return Ok(MergeResult::refused("dirty", overlap));
        }
        let r = self.git(root, &["merge", "--no-ff", "--no-commit", "--no-verify", &t.branch]).await?;
        if r.code == Some(0) {
            let staged = self.git(root, &["diff", "--cached", "--name-only", "HEAD"]).await?.stdout;
            if staged.trim().is_empty() {
                self.git(root, &["merge", "--abort"]).await?;
                return Ok(MergeResult::refused("empty", vec![]));
            }
            return Ok(MergeResult::ok());
        }
        let u = self.git(root, &["diff", "--name-only", "--diff-filter=U"]).await?;
        let files = u.stdout.lines().map(str::trim).filter(|x| !x.is_empty()).map(str::to_string).collect();
        self.git(root, &["merge", "--abort"]).await?;
        Ok(MergeResult::refused("conflict", files))
    }

    async fn leftovers(&self) -> Vec<WorkerTree> {
        let Ok(r) = self.git(&self.repo_root, &["worktree", "list", "--porcelain"]).await else { return vec![] };
        if r.code != Some(0) {
            return vec![];
        }
        static WT: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?m)^worktree (.+)$").unwrap());
        static HEAD: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?m)^HEAD (.+)$").unwrap());
        let base = key(&self.base_dir);
        let mut out = vec![];
        for block in r.stdout.replace("\r\n", "\n").split("\n\n") {
            let Some(p) = WT.captures(block).map(|c| c[1].trim().to_string()) else { continue };
            let sha = HEAD.captures(block).map(|c| c[1].trim().to_string()).unwrap_or_default();
            if !self.under_base(&p) {
                continue;
            }
            let rel = key(Path::new(&p))[base.len() + 1..].to_string();
            let parts: Vec<&str> = rel.split('/').collect();
            if parts.len() != 2 {
                continue;
            }
            // Keep the original case for ids (ids are lowercase by rule anyway).
            let path = self.dir_of(parts[0], parts[1]);
            out.push(WorkerTree { mission_id: parts[0].into(), node_id: parts[1].into(), path: path.display().to_string(), branch: branch_of(parts[0], parts[1]), base_sha: sha });
        }
        out
    }
}

static RESERVED: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^\.orbyte/context(/|$)").unwrap());

/// Changed files outside every owned path (an empty ownership list means the node may change nothing). Project memory
/// is never a worker's to change, even when the plan lists it as owned.
pub fn ownership_violations(changed: &[String], owned: &[String]) -> Vec<String> {
    changed.iter().filter(|f| RESERVED.is_match(&f.replace('\\', "/")) || !owned.iter().any(|o| paths_overlap(o, f))).cloned().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ownership() {
        let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        assert_eq!(ownership_violations(&s(&["src/a.ts", "b.ts", ".orbyte/context/x.md"]), &s(&["src", ".orbyte"])), s(&["b.ts", ".orbyte/context/x.md"]));
        assert_eq!(ownership_violations(&s(&["a"]), &[]), s(&["a"]));
    }

    #[tokio::test]
    async fn node_modules_is_linked_for_checks_and_only_the_link_is_removed() {
        let d = tempfile::tempdir().unwrap();
        let (repo, tree) = (d.path().join("repo"), d.path().join("tree"));
        std::fs::create_dir_all(repo.join("node_modules/pkg")).unwrap();
        std::fs::write(repo.join("node_modules/pkg/index.js"), "x").unwrap();
        std::fs::create_dir_all(&tree).unwrap();
        {
            let link = link_node_modules(&repo, &tree).await;
            assert!(link.linked());
            assert_eq!(std::fs::read_to_string(tree.join("node_modules/pkg/index.js")).unwrap(), "x");
            // A second link while one exists is not attempted.
            assert!(!link_node_modules(&repo, &tree).await.linked());
        }
        assert!(std::fs::symlink_metadata(tree.join("node_modules")).is_err(), "the link is gone");
        assert!(repo.join("node_modules/pkg/index.js").exists(), "the project's node_modules is untouched");
        // A real folder is never removed by the unlink helper.
        std::fs::create_dir_all(tree.join("node_modules/own")).unwrap();
        unlink_dir_link(&tree.join("node_modules"));
        assert!(tree.join("node_modules/own").exists());
        assert!(!link_node_modules(&repo, &tree).await.linked(), "a worktree with its own node_modules keeps it");
        // No node_modules in the project: nothing to link.
        assert!(!link_node_modules(&d.path().join("none"), &d.path().join("t2")).await.linked());
    }
}
