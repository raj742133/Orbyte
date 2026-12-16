//! Process helpers shared by the preview and the headless-Chrome modules (ports of `allowListEnv`, `cleanEnv`,
//! `processTable`, `descendants`, `defaultNpm` from `process.ts` / `proof.ts`).
use once_cell::sync::Lazy;
use orbyte_core::process::{run, which, RunOpts};
use regex::Regex;
use std::collections::HashMap;
use std::path::PathBuf;
use std::time::Duration;

static BASE_ENV_ALLOW: Lazy<Vec<Regex>> = Lazy::new(|| {
    [
        r"(?i)^(PATH|PATHEXT|COMSPEC|SYSTEMROOT|SYSTEMDRIVE|WINDIR|TEMP|TMP|TMPDIR|HOME|HOMEDRIVE|HOMEPATH|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES|PROGRAMFILES\(X86\)|PROGRAMW6432|COMMONPROGRAMFILES|COMMONPROGRAMFILES\(X86\)|COMMONPROGRAMW6432|USERNAME|USERDOMAIN|COMPUTERNAME|OS|NUMBER_OF_PROCESSORS|PROCESSOR_[A-Z]+|SHELL|TERM|LANG|LANGUAGE|TZ|NO_COLOR|FORCE_COLOR|CI|NODE_ENV|PORT|HOST)$",
        r"(?i)^LC_",
        r"(?i)^XDG_",
        r"(?i)^(HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|REQUESTS_CA_BUNDLE)$",
        r"(?i)^npm_config_(registry|cache|prefix|userconfig|globalconfig|proxy|https_proxy|noproxy)$",
    ]
    .iter()
    .map(|r| Regex::new(r).unwrap())
    .collect()
});
static SECRETISH: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)token|secret|password|passwd|credential|api[_-]?key|private[_-]?key").unwrap());

/// Only well-known, non-secret variables are passed to child processes.
pub fn allow_list_env() -> Vec<(String, String)> {
    std::env::vars().filter(|(k, _)| BASE_ENV_ALLOW.iter().any(|r| r.is_match(k))).collect()
}

/// `cleanEnv`: the allow list minus anything that looks like a secret.
pub fn clean_env() -> Vec<(String, String)> {
    allow_list_env().into_iter().filter(|(k, _)| !SECRETISH.is_match(k)).collect()
}

/// pid -> parent pid (Windows: one CIM query, same as `processTable`).
pub async fn process_table() -> HashMap<u32, u32> {
    let mut m = HashMap::new();
    #[cfg(windows)]
    let out = run("powershell", ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId)\" }"], &RunOpts { timeout: Duration::from_secs(20), ..Default::default() }, None).await;
    #[cfg(not(windows))]
    let out = run("ps", ["-A", "-o", "pid=,ppid="], &RunOpts { timeout: Duration::from_secs(20), ..Default::default() }, None).await;
    if let Ok(o) = out {
        for line in o.stdout.lines() {
            let mut it = line.split_whitespace();
            if let (Some(a), Some(b)) = (it.next().and_then(|x| x.parse().ok()), it.next().and_then(|x| x.parse().ok())) {
                m.insert(a, b);
            }
        }
    }
    m
}

/// Every descendant of `pid` in a pid -> parent table.
pub fn descendants(pid: u32, table: &HashMap<u32, u32>) -> Vec<u32> {
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for (&c, &p) in table {
        if c != p {
            children.entry(p).or_default().push(c);
        }
    }
    let mut out = vec![];
    let mut queue = std::collections::VecDeque::from([pid]);
    while let Some(p) = queue.pop_front() {
        for &c in children.get(&p).map(Vec::as_slice).unwrap_or(&[]) {
            if !out.contains(&c) {
                out.push(c);
                queue.push_back(c);
            }
        }
    }
    out
}

/// npm as `node npm-cli.js` on Windows (no .cmd shim, so no shell), plain `npm` elsewhere.
pub fn default_npm() -> Option<(PathBuf, Vec<String>)> {
    if !cfg!(windows) {
        return which("npm").map(|p| (p, vec![]));
    }
    let node = which("node")?;
    let cli = node.parent()?.join("node_modules").join("npm").join("bin").join("npm-cli.js");
    cli.exists().then(|| (node, vec![cli.to_string_lossy().into_owned()]))
}

pub const CHROME_PATHS: [&str; 3] = [
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
];

pub fn find_chrome() -> Option<PathBuf> {
    CHROME_PATHS.iter().map(PathBuf::from).find(|p| p.exists())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn descendants_walk_the_tree() {
        let t: HashMap<u32, u32> = [(2, 1), (3, 2), (4, 3), (5, 9), (1, 1)].into_iter().collect();
        let mut d = descendants(1, &t);
        d.sort();
        assert_eq!(d, vec![2, 3, 4]);
    }
    #[test]
    fn secrets_are_not_passed_on() {
        assert!(SECRETISH.is_match("GITHUB_TOKEN"));
        assert!(BASE_ENV_ALLOW.iter().any(|r| r.is_match("PATH")));
        assert!(!BASE_ENV_ALLOW.iter().any(|r| r.is_match("ANTHROPIC_API_KEY")));
    }
}
