//! Gives Antigravity the same browser testing tools as Claude Code (agy-test-tools.ts). agy print mode has no per-run
//! MCP flag, so the servers are registered in agy's own config with `agy mcp add`: a lasting change, made only when the
//! user turns it on and confirms, and undone with `agy mcp remove`.
use crate::stream::{allow_list_env, process_env, spawn_stream, which_cli, StreamOpts};
use orbyte_core::{AppError, AppResult};
use serde::Serialize;
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const AGY_SERVER_NAMES: [(&str, &str); 2] = [("playwright", "orbyte-playwright"), ("chrome-devtools", "orbyte-chrome-devtools")];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct AgyTestToolsStatus {
    pub available: bool,
    pub enabled: bool,
}

/// The `agy mcp add` argument lists for the test servers (flags before the name; `--` before the command). Pure.
pub fn agy_add_args(servers: &Map<String, Value>) -> Vec<Vec<String>> {
    let mut out = vec![];
    for (key, name) in AGY_SERVER_NAMES {
        let Some(s) = servers.get(key) else { continue };
        let mut args = vec!["mcp".to_string(), "add".to_string()];
        if let Some(Value::Object(env)) = s.get("env") {
            for (k, v) in env {
                args.push("--env".into());
                args.push(format!("{k}={}", v.as_str().unwrap_or("")));
            }
        }
        args.push(name.into());
        args.push("--".into());
        args.push(s.get("command").and_then(Value::as_str).unwrap_or("").into());
        for a in s.get("args").and_then(Value::as_array).into_iter().flatten() {
            args.push(a.as_str().unwrap_or("").into());
        }
        out.push(args);
    }
    out
}

async fn run_agy(file: &Path, args: &[String]) -> (Option<i32>, String) {
    let mut lines = vec![];
    let r = spawn_stream(file, args, StreamOpts { cwd: None, env: allow_list_env(&process_env(), &[]), timeout: Duration::from_secs(30), cancel: None, input: None, max_bytes: 256 * 1024 }, |l| lines.push(l.to_string())).await;
    match r {
        Ok(r) => (r.code, format!("{}\n{}", lines.join("\n"), r.stderr_tail)),
        Err(_) => (None, String::new()),
    }
}

pub async fn status(file: Option<PathBuf>) -> AgyTestToolsStatus {
    let Some(file) = file.or_else(|| which_cli("agy")) else { return AgyTestToolsStatus { available: false, enabled: false } };
    let (_, out) = run_agy(&file, &["mcp".into(), "list".into()]).await;
    AgyTestToolsStatus { available: true, enabled: AGY_SERVER_NAMES.iter().all(|(_, n)| out.contains(n)) }
}

/// `servers`: the test MCP server entries (None when no browser is installed). `confirm`: the user's dialog answer.
pub async fn set(file: Option<PathBuf>, on: bool, servers: Option<Map<String, Value>>, confirm: impl std::future::Future<Output = bool>) -> AppResult<AgyTestToolsStatus> {
    let Some(file) = file.or_else(|| which_cli("agy")) else { return Ok(AgyTestToolsStatus { available: false, enabled: false }) };
    if on {
        let servers = servers.ok_or_else(|| AppError::internal("No Chrome or Edge was found, so the testing tools cannot run."))?;
        if !confirm.await {
            return Ok(status(Some(file)).await);
        }
        for args in agy_add_args(&servers) {
            let (code, _) = run_agy(&file, &args).await;
            if code != Some(0) {
                return Err(AppError::internal(format!("agy mcp add failed (exit {})", code.map(|c| c.to_string()).unwrap_or_else(|| "none".into()))));
            }
        }
    } else {
        for (_, name) in AGY_SERVER_NAMES {
            run_agy(&file, &["mcp".into(), "remove".into(), name.into()]).await;
        }
    }
    Ok(status(Some(file)).await)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn add_args() {
        let s = json!({
            "playwright": { "command": "node", "args": ["pw.js", "--headless"], "env": { "A": "1" } },
            "chrome-devtools": { "command": "node", "args": ["dt.js"] }
        });
        assert_eq!(
            agy_add_args(s.as_object().unwrap()),
            vec![
                vec!["mcp", "add", "--env", "A=1", "orbyte-playwright", "--", "node", "pw.js", "--headless"].into_iter().map(String::from).collect::<Vec<_>>(),
                vec!["mcp", "add", "orbyte-chrome-devtools", "--", "node", "dt.js"].into_iter().map(String::from).collect::<Vec<_>>(),
            ]
        );
    }

    #[tokio::test]
    async fn unusable_agy_and_missing_browser() {
        // An agy path that cannot start: listed as installed but not enabled; turning on without a browser fails.
        let missing = PathBuf::from("Z:/definitely/not/agy.exe");
        let st = status(Some(missing.clone())).await;
        assert_eq!(st, AgyTestToolsStatus { available: true, enabled: false });
        assert!(set(Some(missing), true, None, async { true }).await.is_err());
    }
}
