//! Running external programs (git, eslint, docker, agent CLIs...): no console window, a timeout, an output
//! cap, cancellation that kills the whole process tree, and PATH/PATHEXT resolution (`npx` → `npx.cmd`).
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
pub use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone)]
pub struct RunOpts {
    pub cwd: Option<PathBuf>,
    pub env: Vec<(String, String)>,
    pub env_remove: Vec<String>,
    pub stdin: Option<Vec<u8>>,
    pub timeout: Duration,
    /// Per stream; output beyond this is dropped and `truncated` is set.
    pub max_output: usize,
}

impl Default for RunOpts {
    fn default() -> Self {
        Self { cwd: None, env: vec![], env_remove: vec![], stdin: None, timeout: Duration::from_secs(60), max_output: 8 * 1024 * 1024 }
    }
}

#[derive(Debug, Clone, Default)]
pub struct RunOutput {
    /// `None` when killed (timeout, cancel) or ended by a signal.
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
    pub cancelled: bool,
    pub truncated: bool,
}

impl RunOutput {
    pub fn success(&self) -> bool {
        self.code == Some(0)
    }
}

/// Windows: `CREATE_NO_WINDOW`, so a GUI app does not flash consoles.
#[cfg(windows)]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Finds `program` on PATH (with PATHEXT on Windows). Absolute or relative paths are returned as they are.
pub fn which(program: &str) -> Option<PathBuf> {
    let p = Path::new(program);
    if p.components().count() > 1 || p.is_absolute() {
        return p.exists().then(|| p.to_path_buf());
    }
    let exts: Vec<String> = if cfg!(windows) {
        let pe = std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into());
        std::iter::once(String::new()).chain(pe.split(';').filter(|e| !e.is_empty()).map(|e| e.to_lowercase())).collect()
    } else {
        vec![String::new()]
    };
    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path) {
        for ext in &exts {
            let cand = dir.join(format!("{program}{ext}"));
            if cand.is_file() {
                // On Windows a bare name without extension is not runnable (e.g. the `npx` sh script next to npx.cmd).
                if cfg!(windows) && ext.is_empty() && cand.extension().is_none() {
                    continue;
                }
                return Some(cand);
            }
        }
    }
    None
}

/// A `tokio::process::Command` for `program`, resolved on PATH; `.cmd`/`.bat` run through `cmd.exe /d /s /c`.
/// Arguments to batch files are quoted by Rust's std (which rejects unsafe ones), never built into a string by us.
pub fn command<I, S>(program: &str, args: I) -> tokio::process::Command
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let resolved = which(program).unwrap_or_else(|| PathBuf::from(program));
    let mut cmd = tokio::process::Command::new(&resolved);
    cmd.args(args);
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd.kill_on_drop(true);
    if let Some(h) = e2e_home() {
        cmd.env("USERPROFILE", &h).env("HOME", &h);
    }
    cmd
}

/// Runs to completion (or timeout / cancel) and collects output.
pub async fn run<I, S>(program: &str, args: I, opts: &RunOpts, cancel: Option<&CancellationToken>) -> std::io::Result<RunOutput>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let mut cmd = command(program, args);
    if let Some(c) = &opts.cwd {
        cmd.current_dir(c);
    }
    for k in &opts.env_remove {
        cmd.env_remove(k);
    }
    for (k, v) in &opts.env {
        cmd.env(k, v);
    }
    cmd.stdin(if opts.stdin.is_some() { Stdio::piped() } else { Stdio::null() });
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn()?;
    let pid = child.id();
    if let (Some(data), Some(mut sin)) = (opts.stdin.clone(), child.stdin.take()) {
        tokio::spawn(async move {
            let _ = sin.write_all(&data).await;
            let _ = sin.shutdown().await;
        });
    }
    let max = opts.max_output;
    let out_task = tokio::spawn(read_capped(child.stdout.take(), max));
    let err_task = tokio::spawn(read_capped(child.stderr.take(), max));
    let never = CancellationToken::new();
    let cancel = cancel.unwrap_or(&never);
    let mut res = RunOutput::default();
    tokio::select! {
        status = child.wait() => { res.code = status?.code(); }
        _ = tokio::time::sleep(opts.timeout) => { res.timed_out = true; }
        _ = cancel.cancelled() => { res.cancelled = true; }
    }
    if res.timed_out || res.cancelled {
        if let Some(pid) = pid {
            kill_tree(pid).await;
        }
        let _ = child.kill().await;
    }
    let (o, t1) = out_task.await.unwrap_or_default();
    let (e, t2) = err_task.await.unwrap_or_default();
    res.stdout = o;
    res.stderr = e;
    res.truncated = t1 || t2;
    Ok(res)
}

async fn read_capped<R: tokio::io::AsyncRead + Unpin>(r: Option<R>, max: usize) -> (String, bool) {
    let Some(mut r) = r else { return (String::new(), false) };
    let mut buf = Vec::new();
    let mut chunk = [0u8; 16 * 1024];
    let mut truncated = false;
    loop {
        match r.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                let room = max.saturating_sub(buf.len());
                if room < n {
                    truncated = true;
                }
                buf.extend_from_slice(&chunk[..n.min(room)]);
            }
        }
    }
    (String::from_utf8_lossy(&buf).into_owned(), truncated)
}

/// Kills a process and all its descendants (Windows: `taskkill /T /F`; elsewhere: the process group, then the pid).
pub async fn kill_tree(pid: u32) {
    #[cfg(windows)]
    {
        let mut c = tokio::process::Command::new("taskkill");
        c.args(["/PID", &pid.to_string(), "/T", "/F"]).stdout(Stdio::null()).stderr(Stdio::null());
        c.creation_flags(CREATE_NO_WINDOW);
        let _ = c.status().await;
    }
    #[cfg(not(windows))]
    {
        let _ = tokio::process::Command::new("kill").args(["-TERM", &format!("-{pid}")]).status().await;
        let _ = tokio::process::Command::new("kill").args(["-KILL", &pid.to_string()]).status().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn runs_and_captures() {
        let (prog, args): (&str, Vec<&str>) = if cfg!(windows) { ("cmd", vec!["/c", "echo hello& echo oops 1>&2"]) } else { ("sh", vec!["-c", "echo hello; echo oops >&2"]) };
        let out = run(prog, args, &RunOpts::default(), None).await.unwrap();
        assert!(out.success());
        assert!(out.stdout.contains("hello"));
        assert!(out.stderr.contains("oops"));
    }

    #[tokio::test]
    async fn timeout_kills() {
        let opts = RunOpts { timeout: Duration::from_millis(300), ..Default::default() };
        let (prog, args): (&str, Vec<&str>) = if cfg!(windows) { ("powershell", vec!["-NoProfile", "-Command", "Start-Sleep 20"]) } else { ("sleep", vec!["20"]) };
        let t = std::time::Instant::now();
        let out = run(prog, args, &opts, None).await.unwrap();
        assert!(out.timed_out);
        assert!(t.elapsed() < Duration::from_secs(10));
    }

    #[tokio::test]
    async fn cancel_and_cap() {
        let tok = CancellationToken::new();
        let t2 = tok.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(300)).await;
            t2.cancel();
        });
        let (prog, args): (&str, Vec<&str>) = if cfg!(windows) { ("powershell", vec!["-NoProfile", "-Command", "Start-Sleep 20"]) } else { ("sleep", vec!["20"]) };
        let out = run(prog, args, &RunOpts::default(), Some(&tok)).await.unwrap();
        assert!(out.cancelled);
        let opts = RunOpts { max_output: 10, ..Default::default() };
        let (prog, args): (&str, Vec<&str>) = if cfg!(windows) { ("cmd", vec!["/c", "echo 0123456789012345678901234567890"]) } else { ("sh", vec!["-c", "echo 0123456789012345678901234567890"]) };
        let out = run(prog, args, &opts, None).await.unwrap();
        assert!(out.truncated);
        assert_eq!(out.stdout.len(), 10);
    }

    #[test]
    fn which_finds_git() {
        assert!(which("git").is_some());
        assert!(which("definitely-not-a-program-xyz").is_none());
    }
}

/// Dev/E2E only (debug builds): a stand-in home folder. Tests cannot change USERPROFILE for the whole app because
/// WebView2 then fails to start, so the home lookups and child processes use this instead.
pub fn e2e_home() -> Option<PathBuf> {
    if !cfg!(debug_assertions) {
        return None;
    }
    std::env::var_os("ORBYTE_E2E_HOME").map(PathBuf::from)
}

/// The user's home folder (`USERPROFILE`, else `HOME`), or the E2E stand-in.
pub fn home_dir() -> Option<PathBuf> {
    e2e_home().or_else(|| std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).map(PathBuf::from))
}
