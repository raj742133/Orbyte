//! Streaming child processes for the agent CLIs (TS `spawnStream`, `allowListEnv`, `which` in src/main/process.ts):
//! argv only (no shell), an allow-listed environment, stdout delivered line by line, a total stdout cap, a timeout and
//! cancellation that kill the whole process tree.
use once_cell::sync::Lazy;
use orbyte_core::process::{command, kill_tree};
use orbyte_core::CancellationToken;
use regex::Regex;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

static BASE_ENV_ALLOW: Lazy<Vec<Regex>> = Lazy::new(|| {
    [
        r"(?i)^(PATH|PATHEXT|COMSPEC|SYSTEMROOT|SYSTEMDRIVE|WINDIR|TEMP|TMP|TMPDIR|HOME|HOMEDRIVE|HOMEPATH|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES|PROGRAMFILES\(X86\)|PROGRAMW6432|COMMONPROGRAMFILES|COMMONPROGRAMFILES\(X86\)|COMMONPROGRAMW6432|USERNAME|USERDOMAIN|COMPUTERNAME|OS|NUMBER_OF_PROCESSORS|PROCESSOR_[A-Z]+|SHELL|TERM|LANG|LANGUAGE|TZ|NO_COLOR|FORCE_COLOR|CI|NODE_ENV|PORT|HOST)$",
        r"(?i)^LC_",
        r"(?i)^XDG_",
        r"(?i)^(HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|REQUESTS_CA_BUNDLE)$",
        r"(?i)^npm_config_(registry|cache|prefix|userconfig|globalconfig|proxy|https_proxy|noproxy)$",
    ]
    .iter()
    .map(|p| Regex::new(p).expect("valid env pattern"))
    .collect()
});

/// Environment for child processes Orbyte starts for the user: an allow-list, so ambient secrets never leak.
pub fn allow_list_env(src: &[(String, String)], extra: &[Regex]) -> Vec<(String, String)> {
    src.iter().filter(|(k, _)| BASE_ENV_ALLOW.iter().any(|r| r.is_match(k)) || extra.iter().any(|r| r.is_match(k))).cloned().collect()
}

pub fn process_env() -> Vec<(String, String)> {
    std::env::vars().collect()
}

/// An executable on PATH, absolute PATH entries only (no planting from the cwd). Windows: `.exe` first, then PATHEXT.
pub fn which_cli(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    let exts: Vec<String> = if cfg!(windows) {
        let pe = std::env::var("PATHEXT").unwrap_or_else(|_| ".EXE;.CMD;.BAT".into());
        std::iter::once(".exe".to_string()).chain(pe.split(';').map(|e| e.to_lowercase()).filter(|e| !e.is_empty() && e != ".exe")).collect()
    } else {
        vec![String::new()]
    };
    for dir in std::env::split_paths(&path) {
        if !dir.is_absolute() {
            continue;
        }
        for ext in &exts {
            let p = dir.join(format!("{name}{ext}"));
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

/// Where to find a CLI: the executable and arguments that go before Orbyte's own (tests run a Node script).
#[derive(Debug, Clone)]
pub struct CliPath {
    pub file: PathBuf,
    pub prefix_args: Vec<String>,
}

pub struct StreamOpts<'a> {
    pub cwd: Option<&'a Path>,
    pub env: Vec<(String, String)>,
    pub timeout: Duration,
    pub cancel: Option<&'a CancellationToken>,
    /// Written to stdin, then closed. Without it stdin is empty.
    pub input: Option<String>,
    /// Total stdout cap; exceeding it kills the process and sets `truncated`.
    pub max_bytes: usize,
}

#[derive(Debug, Default, Clone)]
pub struct StreamResult {
    pub code: Option<i32>,
    pub timed_out: bool,
    pub cancelled: bool,
    pub truncated: bool,
    /// Last 4 KB of stderr, for error messages only. Callers must redact before showing it.
    pub stderr_tail: String,
}

enum Msg {
    Line(String),
    Truncated,
}

/// Spawns `file args` (no shell), calls `on_line` once per complete stdout line, and kills the tree on cancel/timeout.
pub async fn spawn_stream(file: &Path, args: &[String], opts: StreamOpts<'_>, mut on_line: impl FnMut(&str)) -> std::io::Result<StreamResult> {
    let mut res = StreamResult::default();
    if opts.cancel.map(|c| c.is_cancelled()).unwrap_or(false) {
        res.cancelled = true;
        return Ok(res);
    }
    if !file.is_absolute() {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "spawnStream(): executable must be an absolute path"));
    }
    let mut cmd = command(&file.to_string_lossy(), args);
    if let Some(c) = opts.cwd {
        cmd.current_dir(c);
    }
    cmd.env_clear();
    for (k, v) in &opts.env {
        cmd.env(k, v);
    }
    cmd.stdin(if opts.input.is_some() { Stdio::piped() } else { Stdio::null() });
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn()?;
    let pid = child.id();
    if let (Some(data), Some(mut sin)) = (opts.input.clone(), child.stdin.take()) {
        tokio::spawn(async move {
            let _ = sin.write_all(data.as_bytes()).await;
            let _ = sin.shutdown().await;
        });
    }
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Msg>();
    let stdout = child.stdout.take();
    let max = opts.max_bytes;
    tokio::spawn(async move {
        let Some(out) = stdout else { return };
        let mut r = BufReader::new(out);
        let mut total = 0usize;
        let mut buf = Vec::new();
        loop {
            buf.clear();
            match r.read_until(b'\n', &mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    total += n;
                    if total > max {
                        let _ = tx.send(Msg::Truncated);
                        return; // stop reading at once; the stream is dropped
                    }
                    let complete = buf.last() == Some(&b'\n');
                    let mut line = String::from_utf8_lossy(&buf).into_owned();
                    if complete {
                        line.pop();
                        if line.ends_with('\r') {
                            line.pop();
                        }
                        if !line.is_empty() {
                            let _ = tx.send(Msg::Line(line));
                        }
                    } else if !line.trim().is_empty() {
                        let _ = tx.send(Msg::Line(line.trim().to_string()));
                    }
                }
            }
        }
    });
    let stderr = child.stderr.take();
    let err_task = tokio::spawn(async move {
        let Some(mut e) = stderr else { return String::new() };
        let mut tail: Vec<u8> = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            match e.read(&mut chunk).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    tail.extend_from_slice(&chunk[..n]);
                    if tail.len() > 4096 {
                        tail.drain(..tail.len() - 4096);
                    }
                }
            }
        }
        String::from_utf8_lossy(&tail).into_owned()
    });

    let never = CancellationToken::new();
    let cancel = opts.cancel.unwrap_or(&never);
    let deadline = tokio::time::Instant::now() + opts.timeout;
    let mut exited = false;
    let mut out_done = false;
    let mut stopping = false;
    let mut backstop = tokio::time::Instant::now() + Duration::from_secs(3600 * 24);
    loop {
        if exited && out_done {
            break;
        }
        let mut stop_now = false;
        tokio::select! {
            biased;
            m = rx.recv(), if !out_done => match m {
                Some(Msg::Line(l)) => { if !res.truncated { on_line(&l) } }
                Some(Msg::Truncated) => { res.truncated = true; stop_now = true; out_done = true; }
                None => out_done = true,
            },
            st = child.wait(), if !exited => {
                exited = true;
                if !stopping { res.code = st.ok().and_then(|s| s.code()); }
            }
            _ = tokio::time::sleep_until(deadline), if !stopping => { res.timed_out = true; stop_now = true; }
            _ = cancel.cancelled(), if !stopping => { res.cancelled = true; stop_now = true; }
            _ = tokio::time::sleep_until(backstop), if stopping => break,
        }
        if stop_now && !stopping {
            stopping = true;
            res.code = None;
            if let Some(pid) = pid {
                kill_tree(pid).await;
            }
            let _ = child.start_kill();
            // Hard backstop: if the pipes never close (a survivor holds them), settle anyway.
            backstop = tokio::time::Instant::now() + Duration::from_secs(10);
        }
    }
    if stopping {
        res.code = None;
    }
    res.stderr_tail = tokio::time::timeout(Duration::from_secs(2), err_task).await.ok().and_then(Result::ok).unwrap_or_default();
    Ok(res)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn env_allow_list() {
        let src = vec![("PATH".to_string(), "x".to_string()), ("GEMINI_API_KEY".into(), "k".into()), ("LC_ALL".into(), "C".into()), ("FAKE_X".into(), "1".into())];
        let out = allow_list_env(&src, &[]);
        assert_eq!(out.iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>(), vec!["PATH", "LC_ALL"]);
        let out = allow_list_env(&src, &[Regex::new("^FAKE_").unwrap()]);
        assert_eq!(out.len(), 3);
    }
}
