//! Port of `src/main/git.ts`: status, diff, stage, unstage, commit, branches, fetch/pull/push, discard, amend, undo,
//! history, blame, graph, stash and conflict resolution.
//! No force push, no merge or rebase: pull is fast-forward only. Commit and network operations run with hooks disabled
//! (repo hooks are untrusted code). Absolute git binary, argv only, no pager, no external diff/textconv/fsmonitor.
use orbyte_core::process::{run, which, RunOpts, RunOutput};
use orbyte_core::{AppError, AppResult, ErrorCode};
use once_cell::sync::Lazy;
use regex::Regex;
use serde::Serialize;
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const MAX_DIFF_CHARS: usize = 2 * 1024 * 1024;
const MAX_STATUS_FILES: usize = 5000;
const NETWORK_TIMEOUT: Duration = Duration::from_secs(120);
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(15);
const DEFAULT_MAX_BUFFER: usize = 10 * 1024 * 1024;
const MAX_PUBLISH_FILE: u64 = 100 * 1024 * 1024;

const SAFE_CONFIG: &[&str] = &["--no-pager", "-c", "core.fsmonitor=false", "-c", "core.quotepath=off", "-c", "diff.external=", "-c", "core.pager=cat", "-c", "color.ui=false"];

/// Credential helper that reads the token from the child env only; nothing is written to argv-visible config values, URLs or .git/config.
pub const TOKEN_ENV: &str = "ORBYTE_GIT_TOKEN";
pub fn token_helper() -> Vec<String> {
    vec![
        "-c".into(),
        "credential.helper=".into(),
        "-c".into(),
        "credential.useHttpPath=true".into(),
        "-c".into(),
        format!("credential.https://github.com.helper=!f() {{ echo username=x-access-token; echo password=${TOKEN_ENV}; }}; f"),
    ]
}

/// A path that does not exist, so git finds no hooks to run.
fn nohook() -> Vec<String> {
    let p = std::env::temp_dir().join("orbyte-no-git-hooks");
    vec!["-c".into(), format!("core.hooksPath={}", p.to_string_lossy())]
}

// ---------------------------------------------------------------- shapes (src/shared/schemas/workspace.ts)

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitFileStatus {
    pub path: String,
    pub index: String,
    pub worktree: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitStatus {
    pub is_repo: bool,
    pub branch: Option<String>,
    pub files: Vec<GitFileStatus>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitDiff {
    pub path: String,
    pub diff: String,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitRemote {
    pub name: String,
    pub url: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitInfo {
    pub is_repo: bool,
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub ahead: i64,
    pub behind: i64,
    pub has_commits: bool,
    pub remotes: Vec<GitRemote>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitBranch {
    pub name: String,
    pub current: bool,
    pub remote: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitCommit {
    pub hash: String,
    pub short: String,
    pub author: String,
    pub date: String,
    pub subject: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitDetail {
    pub hash: String,
    pub diff: String,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitBlame {
    pub hash: String,
    pub short: String,
    pub author: String,
    pub date: String,
    pub summary: String,
    pub uncommitted: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitGraphCommit {
    pub hash: String,
    pub short: String,
    pub parents: Vec<String>,
    pub author: String,
    pub date: String,
    pub refs: Vec<String>,
    pub subject: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitStash {
    pub index: u32,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PreflightWarning {
    pub kind: String,
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BranchHeaders {
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub ahead: i64,
    pub behind: i64,
    pub has_commits: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscardResult {
    pub restored: usize,
    pub untracked: Vec<String>,
}

// ---------------------------------------------------------------- pure helpers

/// First `n` characters (the TS code slices strings to cap them).
pub fn trunc(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

static RESERVED: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(\..*)?$").unwrap());
const MAX_REL_PATH: usize = 1024;
const MAX_SEGMENTS: usize = 64;

fn reject<T>(why: &str) -> AppResult<T> {
    Err(AppError::path_rejected(format!("Path rejected: {why}")))
}

/// Port of `splitRelative` (fs-policy.ts): vets a workspace-relative path. `""` means the workspace root.
pub fn split_relative(rel: &str) -> AppResult<Vec<String>> {
    if rel.encode_utf16().count() > MAX_REL_PATH {
        return reject("too long");
    }
    if rel.is_empty() {
        return Ok(vec![]);
    }
    if rel.chars().any(|c| (c as u32) <= 0x1f) {
        return reject("control character");
    }
    if rel.starts_with('/') || rel.starts_with('\\') {
        return reject("absolute or UNC path");
    }
    let b = rel.as_bytes();
    if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
        return reject("drive path");
    }
    let parts: Vec<&str> = rel.split(['\\', '/']).collect();
    if parts.len() > MAX_SEGMENTS {
        return reject("too deep");
    }
    for p in &parts {
        if p.is_empty() || *p == "." || *p == ".." {
            return reject("empty, \".\" or \"..\" segment");
        }
        if p.contains(':') {
            return reject("\":\" in segment (drive or alternate data stream)");
        }
        if p.chars().any(|c| "<>\"|?*".contains(c)) {
            return reject("reserved character");
        }
        if p.ends_with('.') || p.ends_with(' ') {
            return reject("trailing dot or space");
        }
        if RESERVED.is_match(p) {
            return reject("reserved device name");
        }
    }
    Ok(parts.into_iter().map(String::from).collect())
}

fn vet(paths: &[String]) -> AppResult<Vec<String>> {
    paths
        .iter()
        .map(|p| {
            split_relative(p)?;
            if p.is_empty() {
                return Err(AppError::path_rejected("Path rejected: empty"));
            }
            Ok(format!(":(literal){p}"))
        })
        .collect()
}

/// `YYYY-MM-DDTHH:MM:SS.000Z` for a Unix time (same as `new Date(t * 1000).toISOString()`).
pub fn iso_from_unix(secs: i64) -> String {
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    // Howard Hinnant's civil-from-days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.000Z", rem / 3600, (rem % 3600) / 60, rem % 60)
}

static BLAME_HEAD: Lazy<Regex> = Lazy::new(|| Regex::new(r"^([0-9a-f]{40}) ").unwrap());

/// `git blame --porcelain` output for one line. Pure.
pub fn parse_blame(out: &str) -> Option<GitBlame> {
    let lines: Vec<&str> = out.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
    let hash = BLAME_HEAD.captures(lines.first().copied().unwrap_or(""))?.get(1)?.as_str().to_string();
    let field = |k: &str| -> String {
        let pre = format!("{k} ");
        lines.iter().find(|l| l.starts_with(&pre)).map(|l| l[pre.len()..].to_string()).unwrap_or_default()
    };
    let time: Option<i64> = field("author-time").trim().parse().ok();
    let uncommitted = hash.bytes().all(|b| b == b'0');
    Some(GitBlame {
        short: hash[..7].to_string(),
        author: if uncommitted { "You".into() } else { trunc(&field("author"), 100) },
        date: match time {
            Some(t) if t > 0 => iso_from_unix(t),
            _ => String::new(),
        },
        summary: if uncommitted { "Not committed yet".into() } else { trunc(&field("summary"), 300) },
        uncommitted,
        hash,
    })
}

static HASH40: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[0-9a-f]{40}$").unwrap());

/// `git log --all --format=%H%x1f%P%x1f%an%x1f%aI%x1f%D%x1f%s%x1e` output. Pure.
pub fn parse_graph_log(out: &str) -> Vec<GitGraphCommit> {
    out.split('\x1e')
        .map(str::trim)
        .filter(|x| !x.is_empty())
        .map(|rec| {
            let f: Vec<&str> = rec.split('\x1f').collect();
            let g = |i: usize| f.get(i).copied().unwrap_or("");
            let hash = g(0).to_string();
            GitGraphCommit {
                short: trunc(&hash, 7),
                parents: g(1).split(' ').filter(|s| !s.is_empty()).map(String::from).collect(),
                author: trunc(g(2), 100),
                date: g(3).to_string(),
                refs: g(4)
                    .split(", ")
                    .map(|r| r.strip_prefix("HEAD -> ").map(|x| format!("HEAD → {x}")).unwrap_or_else(|| r.to_string()).trim().to_string())
                    .filter(|r| !r.is_empty())
                    .take(20)
                    .collect(),
                subject: trunc(g(5), 300),
                hash,
            }
        })
        .filter(|c| HASH40.is_match(&c.hash))
        .collect()
}

fn first_line(text: &str, fallback: &str) -> String {
    text.split('\n').map(str::trim).find(|l| !l.is_empty()).map(|l| trunc(l, 300)).unwrap_or_else(|| fallback.to_string())
}

/// JS `a || b` for strings.
fn or<'a>(a: &'a str, b: &'a str) -> &'a str {
    if a.is_empty() {
        b
    } else {
        a
    }
}

static ENV_SAMPLE: Lazy<Regex> = Lazy::new(|| Regex::new(r"\.(example|sample|template)$").unwrap());
static KEY_FILE: Lazy<Regex> = Lazy::new(|| Regex::new(r"\.(key|pem|p12|pfx)$").unwrap());

/// Pure: classify tracked paths. Size checks are done by the caller.
pub fn preflight_kind(p: &str) -> Option<&'static str> {
    let parts: Vec<&str> = p.split('/').collect();
    let base = parts.last().copied().unwrap_or("").to_lowercase();
    if parts[..parts.len() - 1].contains(&"node_modules") {
        return Some("node_modules");
    }
    if base == ".env" || (base.starts_with(".env.") && !ENV_SAMPLE.is_match(&base)) {
        return Some("env");
    }
    if KEY_FILE.is_match(&base) || base == "id_rsa" || base == "id_ed25519" {
        return Some("key");
    }
    None
}

static URL_CREDS: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^([a-z][a-z0-9+.-]*://)[^/@\s]*@").unwrap());

/// Drops any user:password@ from a remote URL so credentials never reach the renderer or logs.
pub fn strip_url_credentials(url: &str) -> String {
    URL_CREDS.replace(url, "$1").into_owned()
}

static AB: Lazy<Regex> = Lazy::new(|| Regex::new(r"^\+(\d+) -(\d+)$").unwrap());

/// Pure parser for the `# branch.*` headers of `status --porcelain=v2 --branch`.
pub fn parse_branch_headers(out: &str) -> BranchHeaders {
    let mut h = BranchHeaders { branch: None, upstream: None, ahead: 0, behind: 0, has_commits: true };
    let mut saw_ab = false;
    for r in out.split('\0') {
        if let Some(v) = r.strip_prefix("# branch.oid ") {
            h.has_commits = v != "(initial)";
        } else if let Some(v) = r.strip_prefix("# branch.head ") {
            h.branch = if v == "(detached)" { None } else { Some(v.to_string()) };
        } else if let Some(v) = r.strip_prefix("# branch.upstream ") {
            h.upstream = Some(v.to_string());
        } else if let Some(v) = r.strip_prefix("# branch.ab ") {
            saw_ab = true;
            if let Some(m) = AB.captures(v) {
                h.ahead = m[1].parse().unwrap_or(0);
                h.behind = m[2].parse().unwrap_or(0);
            }
        }
    }
    // Git omits branch.ab when the configured upstream no longer exists on the remote ([gone]); treat that as unpublished.
    if h.upstream.is_some() && !saw_ab {
        h.upstream = None;
    }
    h
}

pub fn parse_porcelain_v2(out: &str, prefix: &str) -> GitStatus {
    let recs: Vec<&str> = out.split('\0').collect();
    let mut branch = None;
    let mut files = vec![];
    let mut i = 0;
    while i < recs.len() {
        let r = recs[i];
        i += 1;
        if r.is_empty() {
            continue;
        }
        if let Some(head) = r.strip_prefix("# branch.head ") {
            branch = if head == "(detached)" { None } else { Some(head.to_string()) };
            continue;
        }
        let f: Vec<&str> = r.split(' ').collect();
        let (xy, path): (String, Option<String>) = if r.starts_with("1 ") {
            (f[1].to_string(), Some(f.get(8..).map(|x| x.join(" ")).unwrap_or_default()))
        } else if r.starts_with("2 ") {
            i += 1; // the original path follows as its own NUL record
            (f[1].to_string(), Some(f.get(9..).map(|x| x.join(" ")).unwrap_or_default()))
        } else if r.starts_with("u ") {
            (f[1].to_string(), Some(f.get(10..).map(|x| x.join(" ")).unwrap_or_default()))
        } else if let Some(p) = r.strip_prefix("? ") {
            ("??".into(), Some(p.to_string()))
        } else {
            (String::new(), None)
        };
        let Some(path) = path else { continue };
        let Some(rest) = path.strip_prefix(prefix) else { continue };
        let mut c = xy.chars();
        let index = c.next().map(String::from).unwrap_or_default();
        let worktree = c.next().map(String::from).unwrap_or_default();
        files.push(GitFileStatus { path: rest.to_string(), index, worktree });
        if files.len() >= MAX_STATUS_FILES {
            break;
        }
    }
    GitStatus { is_repo: true, branch, files }
}

static REMOTE_LINE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^(\S+)\s+(\S+)\s+\(fetch\)$").unwrap());

fn parse_remotes(out: &str) -> Vec<GitRemote> {
    // Insertion-ordered map, like the TS `Map`.
    let mut order: Vec<String> = vec![];
    let mut seen: BTreeMap<String, String> = BTreeMap::new();
    for l in out.split('\n') {
        if let Some(m) = REMOTE_LINE.captures(l.trim()) {
            let name = m[1].to_string();
            if !seen.contains_key(&name) {
                order.push(name.clone());
            }
            seen.insert(name, strip_url_credentials(&m[2]));
        }
    }
    order.into_iter().map(|name| GitRemote { url: seen[&name].clone(), name }).collect()
}

static REMOTE_NAME: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[A-Za-z0-9._-]{1,50}$").unwrap());
pub static GITHUB_REPO_URL: Lazy<Regex> = Lazy::new(|| Regex::new(r"^https://github\.com/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+(\.git)?$").unwrap());
static COMMIT_ID: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[0-9a-f]{7,40}$").unwrap());

// ---------------------------------------------------------------- the git wrapper

fn base_env() -> Vec<(String, String)> {
    [("GIT_TERMINAL_PROMPT", "0"), ("GIT_OPTIONAL_LOCKS", "0"), ("GIT_PAGER", "cat"), ("LC_ALL", "C")].iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
}

fn unavailable() -> AppError {
    AppError::new(ErrorCode::GitUnavailable, "Git was not found on PATH")
}

/// The system git, resolved on PATH.
pub fn git_path() -> Option<PathBuf> {
    static GIT: Lazy<Option<PathBuf>> = Lazy::new(|| which("git"));
    GIT.clone()
}

#[derive(Debug, Clone)]
pub struct Git {
    pub root: PathBuf,
    git: Option<PathBuf>,
}

struct Call<'a> {
    args: Vec<String>,
    max: usize,
    timeout: Duration,
    env: Vec<(&'a str, &'a str)>,
}

impl Git {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into(), git: git_path() }
    }
    pub fn with_git(root: impl Into<PathBuf>, git: Option<PathBuf>) -> Self {
        Self { root: root.into(), git }
    }

    async fn exec(&self, c: Call<'_>) -> AppResult<RunOutput> {
        let Some(gp) = &self.git else { return Err(unavailable()) };
        let mut argv: Vec<String> = SAFE_CONFIG.iter().map(|s| s.to_string()).collect();
        argv.push("-C".into());
        argv.push(self.root.to_string_lossy().into_owned());
        argv.extend(c.args);
        let mut env = base_env();
        env.extend(c.env.iter().map(|(k, v)| (k.to_string(), v.to_string())));
        let opts = RunOpts { cwd: None, env, env_remove: vec![], stdin: None, timeout: c.timeout, max_output: c.max };
        run(&gp.to_string_lossy(), &argv, &opts, None).await.map_err(AppError::internal)
    }

    async fn git<S: AsRef<str>>(&self, args: &[S]) -> AppResult<RunOutput> {
        self.exec(Call { args: args.iter().map(|s| s.as_ref().to_string()).collect(), max: DEFAULT_MAX_BUFFER, timeout: DEFAULT_TIMEOUT, env: vec![] }).await
    }

    async fn net(&self, args: Vec<String>, env: Vec<(&str, &str)>) -> AppResult<RunOutput> {
        self.exec(Call { args, max: DEFAULT_MAX_BUFFER, timeout: NETWORK_TIMEOUT, env }).await
    }

    fn must(r: RunOutput, fallback: &str) -> AppResult<RunOutput> {
        if !r.success() {
            return Err(AppError::new(ErrorCode::Internal, first_line(or(&r.stderr, &r.stdout), fallback)));
        }
        Ok(r)
    }

    async fn vet_name(&self, name: &str) -> AppResult<()> {
        if name.starts_with('-') {
            return Err(AppError::new(ErrorCode::Internal, "Invalid branch name"));
        }
        Self::must(self.git(&["check-ref-format", "--branch", name]).await?, "Invalid branch name")?;
        Ok(())
    }

    async fn prefix_or_null(&self) -> AppResult<Option<String>> {
        let r = self.git(&["rev-parse", "--show-prefix"]).await?;
        Ok(r.success().then(|| r.stdout.trim().to_string()))
    }

    pub async fn headers(&self) -> AppResult<BranchHeaders> {
        let r = self.git(&["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=no", "--", "."]).await?;
        Ok(parse_branch_headers(if r.success() { &r.stdout } else { "" }))
    }

    pub async fn status(&self) -> AppResult<GitStatus> {
        let Some(prefix) = self.prefix_or_null().await? else {
            return Ok(GitStatus { is_repo: false, branch: None, files: vec![] });
        };
        let r = self.git(&["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all", "--", "."]).await?;
        if !r.success() {
            return Err(AppError::new(ErrorCode::Internal, "git status failed"));
        }
        Ok(parse_porcelain_v2(&r.stdout, &prefix))
    }

    pub async fn diff(&self, rel: &str, staged: bool) -> AppResult<GitDiff> {
        split_relative(rel)?; // same vetting as file paths; rejects '..', absolute, ADS, devices
        if rel.is_empty() {
            return Err(AppError::path_rejected("Path rejected: empty"));
        }
        let mut args: Vec<String> = vec!["diff".into()];
        if staged {
            args.push("--cached".into());
        }
        args.extend(["--no-color", "--no-ext-diff", "--no-textconv", "--"].map(String::from));
        args.push(format!(":(literal){rel}"));
        let r = self.exec(Call { args, max: MAX_DIFF_CHARS * 2, timeout: DEFAULT_TIMEOUT, env: vec![] }).await?;
        if !r.success() && !r.truncated {
            return Err(AppError::new(ErrorCode::Internal, "git diff failed"));
        }
        let truncated = r.truncated || r.stdout.chars().count() > MAX_DIFF_CHARS;
        Ok(GitDiff { path: rel.to_string(), diff: trunc(&r.stdout, MAX_DIFF_CHARS), truncated })
    }

    pub async fn stage(&self, paths: &[String]) -> AppResult<()> {
        let mut args = vec!["add".to_string(), "--".into()];
        args.extend(vet(paths)?);
        let r = self.git(&args).await?;
        if !r.success() {
            return Err(AppError::new(ErrorCode::Internal, first_line(&r.stderr, "git add failed")));
        }
        Ok(())
    }

    pub async fn unstage(&self, paths: &[String]) -> AppResult<()> {
        let specs = vet(paths)?;
        let mut a = vec!["restore".to_string(), "--staged".into(), "--".into()];
        a.extend(specs.iter().cloned());
        let mut r = self.git(&a).await?;
        // A repository with no commits has no HEAD to restore from; drop the paths from the index instead.
        if !r.success() {
            let mut b = vec!["rm".to_string(), "--cached".into(), "-r".into(), "-q".into(), "--".into()];
            b.extend(specs);
            r = self.git(&b).await?;
        }
        if !r.success() {
            return Err(AppError::new(ErrorCode::Internal, first_line(&r.stderr, "git unstage failed")));
        }
        Ok(())
    }

    pub async fn commit(&self, message: &str) -> AppResult<()> {
        let mut a = nohook();
        a.extend(["commit", "--no-verify", "-m", message].map(String::from));
        let r = self.git(&a).await?;
        if !r.success() {
            return Err(AppError::new(ErrorCode::Internal, first_line(or(&r.stderr, &r.stdout), "git commit failed")));
        }
        Ok(())
    }

    pub async fn info(&self) -> AppResult<GitInfo> {
        if self.prefix_or_null().await?.is_none() {
            return Ok(GitInfo { is_repo: false, branch: None, upstream: None, ahead: 0, behind: 0, has_commits: false, remotes: vec![] });
        }
        let h = self.headers().await?;
        let rr = self.git(&["remote", "-v"]).await?;
        let remotes = if rr.success() { parse_remotes(&rr.stdout) } else { vec![] };
        Ok(GitInfo { is_repo: true, branch: h.branch, upstream: h.upstream, ahead: h.ahead, behind: h.behind, has_commits: h.has_commits, remotes })
    }

    pub async fn branches(&self) -> AppResult<Vec<GitBranch>> {
        let r = Self::must(self.git(&["for-each-ref", "--format=%(HEAD)\t%(refname)", "refs/heads", "refs/remotes"]).await?, "git branch failed")?;
        let mut out = vec![];
        for line in r.stdout.split('\n') {
            let mut it = line.split('\t');
            let head = it.next().unwrap_or("");
            let Some(rf) = it.next().filter(|s| !s.is_empty()) else { continue };
            if let Some(n) = rf.strip_prefix("refs/heads/") {
                out.push(GitBranch { name: n.into(), current: head == "*", remote: false });
            } else if let Some(n) = rf.strip_prefix("refs/remotes/") {
                if !rf.ends_with("/HEAD") {
                    out.push(GitBranch { name: n.into(), current: false, remote: true });
                }
            }
        }
        out.truncate(500);
        Ok(out)
    }

    pub async fn checkout(&self, name: &str) -> AppResult<()> {
        self.vet_name(name).await?;
        let mut a = nohook();
        a.extend(["switch", "--no-guess", name].map(String::from));
        Self::must(self.git(&a).await?, "git switch failed")?;
        Ok(())
    }

    pub async fn create_branch(&self, name: &str) -> AppResult<()> {
        self.vet_name(name).await?;
        let mut a = nohook();
        a.extend(["switch", "-c", name].map(String::from));
        Self::must(self.git(&a).await?, "git switch failed")?;
        Ok(())
    }

    pub async fn fetch(&self) -> AppResult<String> {
        let mut a = nohook();
        a.extend(["fetch", "--prune"].map(String::from));
        let r = Self::must(self.net(a, vec![]).await?, "git fetch failed")?;
        Ok(first_line(or(&r.stderr, &r.stdout), "Fetched."))
    }

    /// Fast-forward only: a diverged branch is reported, never merged or rebased for the user.
    pub async fn pull(&self) -> AppResult<String> {
        let mut a = nohook();
        a.extend(["pull", "--ff-only", "--no-rebase"].map(String::from));
        let r = Self::must(self.net(a, vec![]).await?, "git pull failed")?;
        Ok(first_line(or(&r.stdout, &r.stderr), "Up to date."))
    }

    pub async fn remotes(&self) -> AppResult<Vec<GitRemote>> {
        let r = Self::must(self.git(&["remote", "-v"]).await?, "git remote failed")?;
        Ok(parse_remotes(&r.stdout))
    }

    /// Adds a remote; refuses to overwrite an existing one.
    pub async fn add_remote(&self, name: &str, url: &str) -> AppResult<()> {
        if !REMOTE_NAME.is_match(name) || name.starts_with('-') {
            return Err(AppError::validation("Invalid remote name"));
        }
        if !GITHUB_REPO_URL.is_match(url) {
            return Err(AppError::validation("Only https://github.com/<owner>/<repo> remotes can be added here"));
        }
        let have = Self::must(self.git(&["remote"]).await?, "git remote failed")?;
        if have.stdout.split('\n').any(|x| x.trim() == name) {
            return Err(AppError::validation(format!("Remote \"{name}\" already exists; it will not be overwritten")));
        }
        Self::must(self.git(&["remote", "add", name, url]).await?, "git remote add failed")?;
        Ok(())
    }

    /// Tracked files that should not be published (secrets, dependencies, huge files).
    pub async fn preflight(&self) -> AppResult<Vec<PreflightWarning>> {
        let r = Self::must(self.exec(Call { args: vec!["ls-files".into(), "-z".into()], max: 32 * 1024 * 1024, timeout: DEFAULT_TIMEOUT, env: vec![] }).await?, "git ls-files failed")?;
        let files: Vec<&str> = r.stdout.split('\0').filter(|s| !s.is_empty()).collect();
        let mut out: Vec<PreflightWarning> = vec![];
        let mut seen_nm: HashSet<String> = HashSet::new();
        for p in &files {
            match preflight_kind(p) {
                Some("node_modules") => {
                    let i = p.find("node_modules").unwrap_or(0);
                    let top = p[..i + "node_modules".len()].to_string();
                    if seen_nm.insert(top.clone()) {
                        out.push(PreflightWarning { kind: "node_modules".into(), path: top });
                    }
                }
                Some(k) => out.push(PreflightWarning { kind: k.into(), path: p.to_string() }),
                None => {}
            }
            if out.len() >= 50 {
                break;
            }
        }
        for p in files.iter().take(20_000) {
            if out.len() >= 50 {
                break;
            }
            let abs = p.split('/').fold(self.root.clone(), |acc, s| acc.join(s));
            if let Ok(m) = tokio::fs::metadata(&abs).await {
                if m.len() > MAX_PUBLISH_FILE {
                    out.push(PreflightWarning { kind: "large".into(), path: p.to_string() });
                }
            }
        }
        Ok(out)
    }

    /// Plain push (sets the upstream on first push). Never forced. A token (GitHub) is passed to git only through the child env.
    pub async fn push(&self, token: Option<&str>) -> AppResult<String> {
        let h = self.headers().await?;
        let Some(branch) = h.branch else { return Err(AppError::new(ErrorCode::Internal, "Switch to a branch before pushing")) };
        if !h.has_commits {
            return Err(AppError::new(ErrorCode::Internal, "Commit something before pushing"));
        }
        let remotes: Vec<String> = Self::must(self.git(&["remote"]).await?, "git remote failed")?.stdout.split('\n').map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).collect();
        if remotes.is_empty() {
            return Err(AppError::new(ErrorCode::Internal, "No remote is configured. Add one (or publish to GitHub) first"));
        }
        let args: Vec<String> = if h.upstream.is_some() {
            vec!["push".into()]
        } else {
            let remote = if remotes.iter().any(|r| r == "origin") { "origin".to_string() } else { remotes[0].clone() };
            vec!["push".into(), "-u".into(), remote, branch]
        };
        let mut a = nohook();
        let r = match token {
            Some(t) => {
                a.extend(token_helper());
                a.extend(args);
                self.net(a, vec![(TOKEN_ENV, t)]).await?
            }
            None => {
                a.extend(args);
                self.net(a, vec![]).await?
            }
        };
        let r = Self::must(r, "git push failed")?;
        Ok(first_line(or(&r.stderr, &r.stdout), "Pushed."))
    }

    /// Restores tracked paths from the index and returns the untracked ones, which the caller moves to the OS trash.
    pub async fn discard(&self, paths: &[String]) -> AppResult<DiscardResult> {
        let mut a = vec!["ls-files".to_string(), "-z".into(), "--".into()];
        a.extend(vet(paths)?);
        let out = Self::must(self.git(&a).await?, "git ls-files failed")?;
        let tracked: HashSet<&str> = out.stdout.split('\0').filter(|s| !s.is_empty()).collect();
        let mine: Vec<String> = paths.iter().filter(|p| tracked.contains(p.as_str())).cloned().collect();
        if !mine.is_empty() {
            let mut b = vec!["restore".to_string(), "--worktree".into(), "--".into()];
            b.extend(vet(&mine)?);
            Self::must(self.git(&b).await?, "git restore failed")?;
        }
        Ok(DiscardResult { restored: mine.len(), untracked: paths.iter().filter(|p| !tracked.contains(p.as_str())).cloned().collect() })
    }

    pub async fn amend(&self, message: Option<&str>) -> AppResult<()> {
        let mut a = nohook();
        a.extend(["commit", "--amend", "--no-verify"].map(String::from));
        match message {
            Some(m) if !m.is_empty() => a.extend(["-m".to_string(), m.to_string()]),
            _ => a.push("--no-edit".into()),
        }
        Self::must(self.git(&a).await?, "git commit --amend failed")?;
        Ok(())
    }

    pub async fn log(&self, limit: Option<i64>) -> AppResult<Vec<GitCommit>> {
        self.log_range(limit, None).await
    }

    /// Commits on this branch that the remote's default branch (origin/HEAD, else origin/main or origin/master) does not
    /// have. Empty when none of those exist.
    pub async fn log_since_default(&self, limit: Option<i64>) -> AppResult<Vec<GitCommit>> {
        for base in ["origin/HEAD", "origin/main", "origin/master"] {
            let r = self.git(&["rev-parse".into(), "--verify".into(), "--quiet".into(), format!("{base}^{{commit}}")]).await?;
            if r.success() {
                return self.log_range(limit, Some(format!("{base}..HEAD"))).await;
            }
        }
        Ok(vec![])
    }

    async fn log_range(&self, limit: Option<i64>, range: Option<String>) -> AppResult<Vec<GitCommit>> {
        let n = limit.filter(|&l| l != 0).unwrap_or(50).clamp(1, 200);
        let mut args = vec!["log".to_string(), format!("-n{n}"), "--no-show-signature".into(), "--format=%H%x1f%h%x1f%an%x1f%aI%x1f%s%x1e".into()];
        if let Some(r) = range {
            args.push(r);
            args.push("--".into());
        }
        let r = self.git(&args).await?;
        if !r.success() {
            return Ok(vec![]); // no commits yet
        }
        Ok(r.stdout
            .split('\x1e')
            .map(str::trim)
            .filter(|x| !x.is_empty())
            .map(|rec| {
                let f: Vec<&str> = rec.split('\x1f').collect();
                let g = |i: usize| f.get(i).copied().unwrap_or("").to_string();
                GitCommit { hash: g(0), short: g(1), author: g(2), date: g(3), subject: trunc(&g(4), 300) }
            })
            .collect())
    }

    pub async fn show(&self, hash: &str) -> AppResult<GitCommitDetail> {
        if !COMMIT_ID.is_match(hash) {
            return Err(AppError::validation("Invalid commit id"));
        }
        let args = ["show", "--no-color", "--no-ext-diff", "--no-textconv", "--stat", "--patch", "--format=%B", hash, "--"].map(String::from).to_vec();
        let r = self.exec(Call { args, max: MAX_DIFF_CHARS * 2, timeout: DEFAULT_TIMEOUT, env: vec![] }).await?;
        if !r.success() && !r.truncated {
            return Err(AppError::new(ErrorCode::Internal, first_line(&r.stderr, "git show failed")));
        }
        let truncated = r.truncated || r.stdout.chars().count() > MAX_DIFF_CHARS;
        Ok(GitCommitDetail { hash: hash.to_string(), diff: trunc(&r.stdout, MAX_DIFF_CHARS), truncated })
    }

    /// GitLens: who last changed one line of a file (None when untracked or not committed yet).
    pub async fn blame(&self, rel: &str, line: i64) -> AppResult<Option<GitBlame>> {
        split_relative(rel)?;
        if rel.is_empty() || line < 1 {
            return Err(AppError::validation("Invalid blame request"));
        }
        // blame takes a plain path (no pathspec magic); rel is vetted above
        let r = self.git(&["blame".to_string(), "--porcelain".into(), "-L".into(), format!("{line},{line}"), "--".into(), rel.into()]).await?;
        if !r.success() {
            return Ok(None);
        }
        Ok(parse_blame(&r.stdout))
    }

    /// Git Graph: commits across all branches with parents and ref names, newest first (capped).
    pub async fn graph(&self, limit: Option<i64>) -> AppResult<Vec<GitGraphCommit>> {
        let n = limit.filter(|&l| l != 0).unwrap_or(300).clamp(1, 1000);
        let r = self.git(&["log".to_string(), "--all".into(), "--date-order".into(), format!("-n{n}"), "--no-show-signature".into(), "--format=%H%x1f%P%x1f%an%x1f%aI%x1f%D%x1f%s%x1e".into()]).await?;
        if !r.success() {
            return Ok(vec![]);
        }
        Ok(parse_graph_log(&r.stdout))
    }

    pub async fn stash_list(&self) -> AppResult<Vec<GitStash>> {
        let r = self.git(&["stash", "list", "--format=%gd%x1f%gs%x1e"]).await?;
        if !r.success() {
            return Ok(vec![]);
        }
        Ok(r.stdout
            .split('\x1e')
            .map(str::trim)
            .filter(|x| !x.is_empty())
            .take(100)
            .enumerate()
            .map(|(i, rec)| GitStash { index: i as u32, message: trunc(rec.split('\x1f').nth(1).unwrap_or(""), 300) })
            .collect())
    }

    pub async fn stash_push(&self, message: Option<&str>) -> AppResult<String> {
        let mut a = nohook();
        a.extend(["stash", "push", "--include-untracked"].map(String::from));
        if let Some(m) = message.filter(|m| !m.is_empty()) {
            a.extend(["-m".to_string(), m.to_string()]);
        }
        let r = Self::must(self.git(&a).await?, "git stash failed")?;
        Ok(first_line(&r.stdout, "Stashed."))
    }

    fn check_stash_index(index: i64) -> AppResult<()> {
        if !(0..=99).contains(&index) {
            return Err(AppError::validation("Invalid stash index"));
        }
        Ok(())
    }

    pub async fn stash_pop(&self, index: i64) -> AppResult<String> {
        Self::check_stash_index(index)?;
        let mut a = nohook();
        a.extend(["stash".to_string(), "pop".into(), format!("stash@{{{index}}}")]);
        let r = Self::must(self.git(&a).await?, "git stash pop failed")?;
        Ok(first_line(&r.stdout, "Applied."))
    }

    pub async fn stash_drop(&self, index: i64) -> AppResult<()> {
        Self::check_stash_index(index)?;
        Self::must(self.git(&["stash".to_string(), "drop".into(), format!("stash@{{{index}}}")]).await?, "git stash drop failed")?;
        Ok(())
    }

    pub async fn resolve_conflict(&self, path: &str, side: &str) -> AppResult<()> {
        if side != "ours" && side != "theirs" {
            return Err(AppError::validation("Invalid side"));
        }
        let spec = vet(&[path.to_string()])?.remove(0);
        let un = Self::must(self.git(&["diff", "--name-only", "--diff-filter=U", "-z"]).await?, "git diff failed")?;
        if !un.stdout.split('\0').any(|p| p == path) {
            return Err(AppError::validation("That file has no merge conflict"));
        }
        Self::must(self.git(&["checkout".to_string(), format!("--{side}"), "--".into(), spec.clone()]).await?, "git checkout failed")?;
        Self::must(self.git(&["add".to_string(), "--".into(), spec]).await?, "git add failed")?;
        Ok(())
    }

    pub async fn undo_last_commit(&self) -> AppResult<()> {
        let r = self.git(&["reset", "--soft", "HEAD~1"]).await?;
        if !r.success() {
            // A root commit has no parent: drop HEAD and keep the index so the files stay staged.
            Self::must(self.git(&["update-ref", "-d", "HEAD"]).await?, "Nothing to undo")?;
        }
        Ok(())
    }
}

/// G4 clone: https://github.com/<owner>/<repo> only, into a destination that does not exist yet. Hooks off, no submodules, https only.
pub async fn clone_repo(url: &str, dest: &Path, token: Option<&str>, git: Option<PathBuf>) -> AppResult<()> {
    let Some(gp) = git else { return Err(unavailable()) };
    if !GITHUB_REPO_URL.is_match(url) {
        return Err(AppError::validation("Only https://github.com/<owner>/<repo> can be cloned here"));
    }
    if dest.exists() {
        return Err(AppError::validation("The destination folder already exists"));
    }
    let mut env: Vec<(String, String)> = [("GIT_TERMINAL_PROMPT", "0"), ("GIT_PAGER", "cat"), ("LC_ALL", "C")].iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
    let mut argv: Vec<String> = SAFE_CONFIG.iter().map(|s| s.to_string()).collect();
    argv.extend(nohook());
    argv.extend(["-c", "protocol.allow=never", "-c", "protocol.https.allow=always"].map(String::from));
    if let Some(t) = token {
        env.push((TOKEN_ENV.into(), t.into()));
        argv.extend(token_helper());
    }
    argv.extend(["clone".to_string(), "--".into(), url.into(), dest.to_string_lossy().into_owned()]);
    let opts = RunOpts { env, timeout: Duration::from_secs(600), max_output: DEFAULT_MAX_BUFFER, ..Default::default() };
    let r = run(&gp.to_string_lossy(), &argv, &opts, None).await.map_err(AppError::internal)?;
    if !r.success() {
        return Err(AppError::new(ErrorCode::Internal, first_line(or(&r.stderr, &r.stdout), "git clone failed")));
    }
    Ok(())
}

/// What publish and pull-request flows need from git (lets tests use a fake repo).
#[async_trait::async_trait]
pub trait RepoOps: Send + Sync {
    async fn info(&self) -> AppResult<GitInfo>;
    async fn remotes(&self) -> AppResult<Vec<GitRemote>>;
    async fn add_remote(&self, name: &str, url: &str) -> AppResult<()>;
    async fn push(&self, token: Option<&str>) -> AppResult<String>;
    async fn preflight(&self) -> AppResult<Vec<PreflightWarning>>;
}

#[async_trait::async_trait]
impl RepoOps for Git {
    async fn info(&self) -> AppResult<GitInfo> {
        Git::info(self).await
    }
    async fn remotes(&self) -> AppResult<Vec<GitRemote>> {
        Git::remotes(self).await
    }
    async fn add_remote(&self, name: &str, url: &str) -> AppResult<()> {
        Git::add_remote(self, name, url).await
    }
    async fn push(&self, token: Option<&str>) -> AppResult<String> {
        Git::push(self, token).await
    }
    async fn preflight(&self) -> AppResult<Vec<PreflightWarning>> {
        Git::preflight(self).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn h(c: char) -> String {
        c.to_string().repeat(40)
    }

    #[test]
    fn parse_blame_reads_fields_and_uncommitted() {
        let out = format!("{} 3 3 1\nauthor Ada Lovelace\nauthor-mail <ada@example.com>\nauthor-time 1700000000\nsummary Fix the loop\nfilename x.ts\n\tcode", h('a'));
        assert_eq!(
            parse_blame(&out),
            Some(GitBlame { hash: h('a'), short: "aaaaaaa".into(), author: "Ada Lovelace".into(), date: "2023-11-14T22:13:20.000Z".into(), summary: "Fix the loop".into(), uncommitted: false })
        );
        assert!(parse_blame(&format!("{} 1 1 1\nauthor Not Committed Yet\nauthor-time 1\nsummary Version of x\n", h('0'))).unwrap().uncommitted);
        assert_eq!(parse_blame("fatal: no such path"), None);
    }

    #[test]
    fn iso_dates_match_js() {
        assert_eq!(iso_from_unix(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_from_unix(951_782_400), "2000-02-29T00:00:00.000Z");
    }

    #[test]
    fn parse_graph_refs_and_parents() {
        let out = format!("{}\x1f{}\x1fAda\x1f2024-01-02T00:00:00Z\x1fHEAD -> main, tag: v1\x1fSecond\x1e\n{}\x1f\x1fAda\x1f2024-01-01T00:00:00Z\x1f\x1fFirst\x1e", h('b'), h('a'), h('a'));
        let c = parse_graph_log(&out);
        let got: Vec<(String, usize, Vec<String>)> = c.iter().map(|c| (c.short.clone(), c.parents.len(), c.refs.clone())).collect();
        assert_eq!(got, vec![("bbbbbbb".into(), 1, vec!["HEAD → main".into(), "tag: v1".into()]), ("aaaaaaa".into(), 0, vec![])]);
    }

    #[test]
    fn porcelain_v2_records() {
        let out = ["# branch.oid abc", "# branch.head main", "1 .M N... 100644 100644 100644 a b src/a file.ts", "2 R. N... 100644 100644 100644 a b R100 src/new.ts", "src/old.ts", "u UU N... 100644 100644 100644 100644 a b c conflict.ts", "? notes/todo.md", ""].join("\0");
        let f = |p: &str, i: &str, w: &str| GitFileStatus { path: p.into(), index: i.into(), worktree: w.into() };
        assert_eq!(
            parse_porcelain_v2(&out, ""),
            GitStatus { is_repo: true, branch: Some("main".into()), files: vec![f("src/a file.ts", ".", "M"), f("src/new.ts", "R", "."), f("conflict.ts", "U", "U"), f("notes/todo.md", "?", "?")] }
        );
        assert_eq!(parse_porcelain_v2("? sub/a.ts\0? other.ts\0", "sub/").files, vec![f("a.ts", "?", "?")]);
    }

    #[test]
    fn branch_headers() {
        let hd = ["# branch.oid abc", "# branch.head main", "# branch.upstream origin/main", "# branch.ab +2 -3", ""].join("\0");
        assert_eq!(parse_branch_headers(&hd), BranchHeaders { branch: Some("main".into()), upstream: Some("origin/main".into()), ahead: 2, behind: 3, has_commits: true });
        assert!(!parse_branch_headers(&["# branch.oid (initial)", "# branch.head main"].join("\0")).has_commits);
        assert_eq!(parse_branch_headers("# branch.head (detached)").branch, None);
        let gone = ["# branch.oid abc", "# branch.head main", "# branch.upstream origin/main", ""].join("\0");
        assert_eq!(parse_branch_headers(&gone).upstream, None);
    }

    #[test]
    fn strips_credentials() {
        assert_eq!(strip_url_credentials("https://user:tok@github.com/a/b.git"), "https://github.com/a/b.git");
        assert_eq!(strip_url_credentials("https://github.com/a/b.git"), "https://github.com/a/b.git");
        assert_eq!(strip_url_credentials("git@github.com:a/b.git"), "git@github.com:a/b.git");
    }

    #[test]
    fn preflight_classifies() {
        assert_eq!(preflight_kind("node_modules/x/index.js"), Some("node_modules"));
        assert_eq!(preflight_kind("pkg/node_modules/y.js"), Some("node_modules"));
        assert_eq!(preflight_kind(".env"), Some("env"));
        assert_eq!(preflight_kind("app/.env.production"), Some("env"));
        assert_eq!(preflight_kind(".env.example"), None);
        assert_eq!(preflight_kind("certs/server.key"), Some("key"));
        assert_eq!(preflight_kind("src/index.ts"), None);
    }

    #[test]
    fn split_relative_rejects_hostile_paths() {
        for bad in ["*.txt", ":(glob)*", "../x", "/etc", "C:/x", "a/./b", "a\0b", "con", "COM1.txt", "a ", "a.", "x:y", "a//b"] {
            assert_eq!(split_relative(bad).unwrap_err().code, ErrorCode::PathRejected, "{bad}");
        }
        assert_eq!(split_relative("src/a b.ts").unwrap(), vec!["src", "a b.ts"]);
        assert!(split_relative("").unwrap().is_empty());
    }

    #[test]
    fn token_helper_has_only_the_variable_name() {
        let j = token_helper().join(" ");
        assert!(j.contains("$ORBYTE_GIT_TOKEN"));
    }
}
