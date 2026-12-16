//! Onboarding tool status (port of `tool-status.ts`): whether Claude Code, the Antigravity CLI and git are installed,
//! their versions, and whether the two agent CLIs are signed in. Only fixed argv is run against the resolved absolute
//! executables (never a shell), with short timeouts. Only booleans and versions leave this module.
use once_cell::sync::Lazy;
use regex::Regex;
use serde::Serialize;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

#[derive(Debug, Clone, Default)]
pub struct ExecOut {
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
}

/// Runs one program with fixed argv. Tests substitute it.
#[async_trait::async_trait]
pub trait Exec: Send + Sync {
    async fn exec(&self, file: &str, args: &[&str], timeout: Duration, max_output: usize) -> Result<ExecOut, String>;
}

pub struct RealExec;
#[async_trait::async_trait]
impl Exec for RealExec {
    async fn exec(&self, file: &str, args: &[&str], timeout: Duration, max_output: usize) -> Result<ExecOut, String> {
        let opts = orbyte_core::process::RunOpts { timeout, max_output, ..Default::default() };
        let r = orbyte_core::process::run(file, args, &opts, None).await.map_err(|e| e.to_string())?;
        Ok(ExecOut { code: r.code, stdout: r.stdout, stderr: r.stderr, timed_out: r.timed_out })
    }
}

pub type Resolve = Arc<dyn Fn(&str) -> Option<PathBuf> + Send + Sync>;

pub fn real_resolve() -> Resolve {
    Arc::new(orbyte_core::process::which)
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CliStatus {
    pub installed: bool,
    pub version: Option<String>,
    pub signed_in: Option<bool>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitStatus {
    pub installed: bool,
    pub version: Option<String>,
    pub user_name: Option<bool>,
    pub user_email: Option<bool>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ToolStatus {
    pub claude: CliStatus,
    pub agy: CliStatus,
    pub git: GitStatus,
}

/// `git config --get <key>` exits 0 with the value when set, 1 when unset; anything else is unknown.
pub fn git_config_set(code: Option<i32>, stdout: &str) -> Option<bool> {
    match code {
        Some(0) => Some(!stdout.trim().is_empty()),
        Some(1) => Some(false),
        _ => None,
    }
}

static VERSION: Lazy<Regex> = Lazy::new(|| Regex::new(r"\d+\.\d+(?:\.\d+)?").unwrap());
static NOT_SIGNED: Lazy<Regex> = Lazy::new(|| Regex::new(r#"(?i)not (logged|signed) in|loggedIn":\s*false"#).unwrap());
static AGY_AUTH: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)auth|sign ?in|log ?in|credential|unauthenticated").unwrap());

/// The first x.y[.z] in a `--version` line.
pub fn version_of(out: &str) -> Option<String> {
    VERSION.find(out).map(|m| m.as_str().to_string())
}

/// `claude auth status` prints JSON with `loggedIn`. Anything else is "unknown".
pub fn claude_signed_in(code: Option<i32>, stdout: &str) -> Option<bool> {
    if let Ok(v) = serde_json::from_str::<serde_json::Value>(stdout.trim()) {
        if let Some(b) = v.get("loggedIn").and_then(|x| x.as_bool()) {
            return Some(b);
        }
    }
    if code == Some(0) {
        return None;
    }
    if NOT_SIGNED.is_match(stdout) {
        Some(false)
    } else {
        None
    }
}

/// `agy usage --json` exits 0 when signed in; an auth message means signed out; anything else is unknown.
pub fn agy_signed_in(code: Option<i32>, text: &str) -> Option<bool> {
    if code == Some(0) {
        return Some(true);
    }
    if AGY_AUTH.is_match(text) {
        Some(false)
    } else {
        None
    }
}

fn path_str(p: &Option<PathBuf>) -> Option<String> {
    p.as_ref().map(|p| p.to_string_lossy().into_owned())
}

async fn version(exec: &dyn Exec, file: &str) -> Option<String> {
    match exec.exec(file, &["--version"], Duration::from_secs(8), 16 * 1024).await {
        Ok(r) if r.code == Some(0) => version_of(&format!("{} {}", r.stdout, r.stderr)),
        _ => None,
    }
}

fn head(s: &str, n: usize) -> &str {
    match s.char_indices().nth(n) {
        Some((i, _)) => &s[..i],
        None => s,
    }
}

pub async fn read_tool_status(resolve: &Resolve, exec: &dyn Exec) -> ToolStatus {
    let claude = path_str(&resolve("claude"));
    let agy = path_str(&resolve("agy"));
    let git = path_str(&resolve("git"));
    let opt_version = |f: Option<String>| async move {
        match f {
            Some(f) => version(exec, &f).await,
            None => None,
        }
    };
    let claude_auth = async {
        let f = claude.as_deref()?;
        let r = exec.exec(f, &["auth", "status"], Duration::from_secs(10), 64 * 1024).await.ok()?;
        claude_signed_in(r.code, &r.stdout)
    };
    let agy_auth = async {
        let f = agy.as_deref()?;
        let r = exec.exec(f, &["usage", "--json"], Duration::from_secs(20), 256 * 1024).await.ok()?;
        if r.timed_out {
            return None;
        }
        let text = format!("{} {}", r.stderr, r.stdout);
        agy_signed_in(r.code, head(&text, 4000))
    };
    // Commit identity: read-only `git config --get` (global/system scope as seen from the app's working directory).
    let git_config = |key: &'static str| {
        let git = git.clone();
        async move {
            let f = git?;
            let r = exec.exec(&f, &["config", "--get", key], Duration::from_secs(8), 16 * 1024).await.ok()?;
            if r.timed_out {
                return None;
            }
            git_config_set(r.code, &r.stdout)
        }
    };
    let (cv, av, gv, cs, a_s, gn, ge) = tokio::join!(
        opt_version(claude.clone()),
        opt_version(agy.clone()),
        opt_version(git.clone()),
        claude_auth,
        agy_auth,
        git_config("user.name"),
        git_config("user.email"),
    );
    ToolStatus {
        claude: CliStatus { installed: claude.is_some(), version: cv, signed_in: cs },
        agy: CliStatus { installed: agy.is_some(), version: av, signed_in: a_s },
        git: GitStatus { installed: git.is_some(), version: gv, user_name: gn, user_email: ge },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use parking_lot::Mutex;

    struct Fake {
        seen: Mutex<Vec<String>>,
        reply: fn(&str, &[&str]) -> Result<ExecOut, String>,
    }
    #[async_trait::async_trait]
    impl Exec for Fake {
        async fn exec(&self, file: &str, args: &[&str], _t: Duration, _m: usize) -> Result<ExecOut, String> {
            self.seen.lock().push(format!("{file} {}", args.join(" ")));
            (self.reply)(file, args)
        }
    }
    fn out(code: i32, stdout: &str) -> Result<ExecOut, String> {
        Ok(ExecOut { code: Some(code), stdout: stdout.into(), ..Default::default() })
    }

    #[tokio::test]
    async fn both_missing_runs_nothing() {
        let f = Fake { seen: Mutex::new(vec![]), reply: |_, _| out(0, "") };
        let none: Resolve = Arc::new(|_| None);
        let s = read_tool_status(&none, &f).await;
        assert_eq!(
            serde_json::to_value(&s).unwrap(),
            serde_json::json!({ "claude": { "installed": false, "version": null, "signedIn": null }, "agy": { "installed": false, "version": null, "signedIn": null }, "git": { "installed": false, "version": null, "userName": null, "userEmail": null } })
        );
        assert!(f.seen.lock().is_empty());
    }

    #[tokio::test]
    async fn versions_and_sign_in_from_fixed_argv() {
        let f = Fake {
            seen: Mutex::new(vec![]),
            reply: |file, args| match (file, args) {
                (_, ["--version"]) if file.contains("claude") => out(0, "2.1.325 (Claude Code)"),
                (_, ["--version"]) if file.contains("agy") => out(0, "agy 1.5.26"),
                (_, ["--version"]) => out(0, "git version 2.47.1.windows.1"),
                (_, ["auth", "status"]) => out(1, r#"{"loggedIn":false,"email":"jane@example.com"}"#),
                (_, ["usage", "--json"]) => Ok(ExecOut { code: Some(1), stderr: "Please sign in first".into(), ..Default::default() }),
                (_, ["config", "--get", "user.name"]) => out(0, "Jane\n"),
                (_, ["config", "--get", "user.email"]) => out(1, ""),
                _ => out(2, ""),
            },
        };
        let r: Resolve = Arc::new(|n| Some(PathBuf::from(format!("C:/bin/{n}.exe"))));
        let s = read_tool_status(&r, &f).await;
        assert_eq!(s.claude, CliStatus { installed: true, version: Some("2.1.325".into()), signed_in: Some(false) });
        assert_eq!(s.agy, CliStatus { installed: true, version: Some("1.5.26".into()), signed_in: Some(false) });
        assert_eq!(s.git, GitStatus { installed: true, version: Some("2.47.1".into()), user_name: Some(true), user_email: Some(false) });
        let j = serde_json::to_string(&s).unwrap();
        assert!(!j.contains("example.com") && !j.contains("Jane"));
        let mut seen = f.seen.lock().clone();
        seen.sort();
        let mut want = vec![
            "C:/bin/agy.exe --version", "C:/bin/agy.exe usage --json", "C:/bin/claude.exe --version", "C:/bin/claude.exe auth status",
            "C:/bin/git.exe --version", "C:/bin/git.exe config --get user.email", "C:/bin/git.exe config --get user.name",
        ];
        want.sort();
        assert_eq!(seen, want);
    }

    #[tokio::test]
    async fn failing_runner_is_unknown() {
        let f = Fake { seen: Mutex::new(vec![]), reply: |_, _| Err("spawn failed".into()) };
        let r: Resolve = Arc::new(|n| (n == "claude").then(|| PathBuf::from("C:/bin/claude.exe")));
        let s = read_tool_status(&r, &f).await;
        assert_eq!(s.claude, CliStatus { installed: true, version: None, signed_in: None });
    }

    #[test]
    fn parses_pieces() {
        assert_eq!(git_config_set(Some(0), "Jane\n"), Some(true));
        assert_eq!(git_config_set(Some(0), "  \n"), Some(false));
        assert_eq!(git_config_set(Some(1), ""), Some(false));
        assert_eq!(git_config_set(Some(128), ""), None);
        assert_eq!(git_config_set(None, ""), None);
        assert_eq!(version_of("claude 2.1.325 (Claude Code)").as_deref(), Some("2.1.325"));
        assert_eq!(version_of("nothing"), None);
        assert_eq!(claude_signed_in(Some(0), r#"{"loggedIn":true}"#), Some(true));
        assert_eq!(claude_signed_in(Some(0), "garbage"), None);
        assert_eq!(agy_signed_in(Some(0), ""), Some(true));
        assert_eq!(agy_signed_in(Some(1), "network unreachable"), None);
        assert_eq!(agy_signed_in(Some(1), "Please sign in"), Some(false));
    }
}
