//! Browser testing tools (agent/test-tools.ts): Playwright MCP and Chrome DevTools MCP, attached to a Claude Code run only
//! when the message asks for testing. Each runs as a stdio MCP server with a throwaway headless browser profile.
use base64::Engine;
use once_cell::sync::Lazy;
use regex::Regex;
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};

pub const PLAYWRIGHT_SERVER: &str = "playwright";
pub const DEVTOOLS_SERVER: &str = "chrome-devtools";
/// Permission rules that allow every tool of the two servers.
pub const TEST_TOOL_RULES: [&str; 2] = ["mcp__playwright", "mcp__chrome-devtools"];

pub static TEST_REQUEST: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)\b(test(?:s|ing|ed)?|e2e|end[- ]to[- ]end|playwright|devtools|dev ?tools|lighthouse|perf(?:ormance)? (?:trace|audit)|console (?:errors?|logs?)|network requests?|smoke[- ]test|qa|repro(?:duce)?|debug (?:the )?(?:page|ui|site|app|layout|browser))\b").unwrap()
});

pub fn wants_test_tools(prompt: &str) -> bool {
    TEST_REQUEST.is_match(prompt)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Browser {
    pub kind: &'static str,
    pub path: PathBuf,
}

pub struct TestToolPaths {
    /// Node executable that runs the servers.
    pub node: PathBuf,
    /// node_modules folder that holds @playwright/mcp and chrome-devtools-mcp.
    pub modules: PathBuf,
    pub out_dir: PathBuf,
    pub browser: Option<Browser>,
}

/// First installed Chrome, else Edge. Windows paths only.
pub fn find_browser(env: &dyn Fn(&str) -> Option<String>, exists: &dyn Fn(&Path) -> bool) -> Option<Browser> {
    let roots: Vec<String> = ["PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"].iter().filter_map(|k| env(k)).filter(|r| !r.is_empty()).collect();
    for (kind, rel) in [("chrome", "Google/Chrome/Application/chrome.exe"), ("msedge", "Microsoft/Edge/Application/msedge.exe")] {
        for root in &roots {
            let p = Path::new(root).join(rel);
            if exists(&p) {
                return Some(Browser { kind, path: p });
            }
        }
    }
    None
}

/// The two stdio server entries for --mcp-config, or None when no browser is installed or the packages are missing.
pub fn test_mcp_servers(p: &TestToolPaths, exists: &dyn Fn(&Path) -> bool) -> Option<Map<String, Value>> {
    let browser = p.browser.as_ref()?;
    let pw = p.modules.join("@playwright").join("mcp").join("cli.js");
    let dt = p.modules.join("chrome-devtools-mcp").join("out").join("Default").join("gen").join("src").join("bin").join("chrome-devtools-mcp.js");
    let env = json!({ "ELECTRON_RUN_AS_NODE": "1", "CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS": "1" });
    let s = |x: &Path| x.to_string_lossy().into_owned();
    let mut servers = Map::new();
    if exists(&pw) {
        servers.insert(
            PLAYWRIGHT_SERVER.into(),
            json!({ "type": "stdio", "command": s(&p.node), "args": [s(&pw), "--isolated", "--headless", "--browser", browser.kind, "--executable-path", s(&browser.path), "--output-dir", s(&p.out_dir)], "env": env }),
        );
    }
    if exists(&dt) {
        servers.insert(
            DEVTOOLS_SERVER.into(),
            json!({ "type": "stdio", "command": s(&p.node), "args": [s(&dt), "--isolated", "--headless", "--executablePath", s(&browser.path), "--usageStatistics=false", "--performanceCrux=false"], "env": env }),
        );
    }
    (!servers.is_empty()).then_some(servers)
}

/// Adds the test servers to an existing --mcp-config JSON (or makes one). Bad JSON in = only the test servers out.
pub fn merge_mcp_config(base: Option<&str>, extra: &Map<String, Value>) -> String {
    let mut servers = Map::new();
    if let Some(b) = base {
        if let Ok(Value::Object(o)) = serde_json::from_str::<Value>(b) {
            if let Some(Value::Object(m)) = o.get("mcpServers") {
                servers = m.clone();
            }
        }
    }
    for (k, v) in extra {
        servers.insert(k.clone(), v.clone());
    }
    json!({ "mcpServers": servers }).to_string()
}

fn safe_name(s: &str) -> String {
    crate::util::take(&s.chars().map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' }).collect::<String>(), 100)
}

/// A task's Playwright output folder: `<project>__<task>`.
pub fn test_artifact_dir(root: &Path, project_id: &str, task_id: Option<&str>) -> PathBuf {
    root.join(format!("{}__{}", safe_name(project_id), task_id.map(safe_name).unwrap_or_else(|| "_chat".into())))
}

const SHOT_MAX_BYTES: u64 = 3 * 1024 * 1024;

fn mtime_ms(m: &std::fs::Metadata) -> i64 {
    m.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// The newest PNG/JPEG screenshots in a project's task folders (and one level of sub-folders), as data URLs.
pub fn list_test_shots(root: &Path, project_id: &str, limit: usize) -> Vec<Value> {
    let prefix = format!("{}__", safe_name(project_id));
    let Ok(rd) = std::fs::read_dir(root) else { return vec![] };
    let mut found: Vec<(PathBuf, String, i64, u64)> = vec![];
    fn scan(dir: &Path, depth: u8, found: &mut Vec<(PathBuf, String, i64, u64)>) {
        let Ok(rd) = std::fs::read_dir(dir) else { return };
        for e in rd.flatten() {
            let p = e.path();
            let Ok(m) = std::fs::metadata(&p) else { continue };
            let name = e.file_name().to_string_lossy().into_owned();
            if m.is_dir() {
                if depth < 1 {
                    scan(&p, depth + 1, found);
                }
            } else {
                let lower = name.to_lowercase();
                if lower.ends_with(".png") || lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
                    found.push((p, crate::util::take(&name, 200), mtime_ms(&m), m.len()));
                }
            }
        }
    }
    for e in rd.flatten() {
        if e.file_name().to_string_lossy().starts_with(&prefix) {
            scan(&e.path(), 0, &mut found);
        }
    }
    found.sort_by(|a, b| b.2.cmp(&a.2));
    let mut out = vec![];
    for (path, name, at, size) in found {
        if out.len() >= limit {
            break;
        }
        if size > SHOT_MAX_BYTES {
            continue;
        }
        let Ok(bytes) = std::fs::read(&path) else { continue };
        let jpeg = bytes.len() > 1 && bytes[0] == 0xff && bytes[1] == 0xd8;
        let png = bytes.starts_with(&[0x89, 0x50, 0x4e, 0x47]);
        if !jpeg && !png {
            continue; // the extension is not trusted; only real PNG/JPEG bytes are shown
        }
        let data = base64::engine::general_purpose::STANDARD.encode(&bytes);
        out.push(json!({ "name": name, "at": at, "dataUrl": format!("data:image/{};base64,{data}", if png { "png" } else { "jpeg" }) }));
    }
    out
}

pub const TEST_ARTIFACT_TTL_MS: i64 = 3 * 24 * 60 * 60 * 1000;
pub const TEST_ARTIFACT_MAX_BYTES: u64 = 500 * 1024 * 1024;

fn size_of(p: &Path) -> u64 {
    let Ok(m) = std::fs::metadata(p) else { return 0 };
    if !m.is_dir() {
        return m.len();
    }
    std::fs::read_dir(p).map(|rd| rd.flatten().map(|e| size_of(&e.path())).sum()).unwrap_or(0)
}

/// Removes task folders older than the TTL, then the oldest until the rest fit under the cap. `keep` is never removed.
pub fn clean_test_artifacts(root: &Path, keep: Option<&Path>, now: i64, ttl: i64, max_bytes: u64) -> usize {
    let Ok(rd) = std::fs::read_dir(root) else { return 0 };
    let mut entries: Vec<(PathBuf, i64, u64)> = vec![];
    for e in rd.flatten() {
        let p = e.path();
        if keep == Some(p.as_path()) {
            continue;
        }
        if let Ok(m) = std::fs::metadata(&p) {
            entries.push((p.clone(), mtime_ms(&m), size_of(&p)));
        }
    }
    entries.sort_by_key(|e| e.1);
    let mut total: u64 = entries.iter().map(|e| e.2).sum();
    let mut removed = 0;
    for (p, mtime, size) in entries {
        if now - mtime <= ttl && total <= max_bytes {
            continue;
        }
        let r = if p.is_dir() { std::fs::remove_dir_all(&p) } else { std::fs::remove_file(&p) };
        if r.is_ok() {
            total = total.saturating_sub(size);
            removed += 1;
        }
    }
    removed
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_test_requests() {
        assert!(wants_test_tools("test the login page"));
        assert!(wants_test_tools("check console errors"));
        assert!(!wants_test_tools("rename the function"));
    }

    #[test]
    fn servers_and_merge() {
        let yes = |_: &Path| true;
        let paths = TestToolPaths { node: "node".into(), modules: "/m".into(), out_dir: "/o".into(), browser: Some(Browser { kind: "chrome", path: "/c/chrome.exe".into() }) };
        let s = test_mcp_servers(&paths, &yes).unwrap();
        assert_eq!(s.len(), 2);
        assert!(s["playwright"]["args"].as_array().unwrap().iter().any(|a| a == "--isolated"));
        assert!(test_mcp_servers(&TestToolPaths { browser: None, ..paths }, &yes).is_none());
        let merged: Value = serde_json::from_str(&merge_mcp_config(Some(r#"{"mcpServers":{"orbyte-preview":{"type":"http"}}}"#), &s)).unwrap();
        assert_eq!(merged["mcpServers"].as_object().unwrap().len(), 3);
        let merged: Value = serde_json::from_str(&merge_mcp_config(Some("bad"), &s)).unwrap();
        assert_eq!(merged["mcpServers"].as_object().unwrap().len(), 2);
        let env = |k: &str| (k == "LOCALAPPDATA").then(|| "C:/L".to_string());
        let only_edge = |p: &Path| p.to_string_lossy().contains("msedge");
        assert_eq!(find_browser(&env, &only_edge).unwrap().kind, "msedge");
    }

    #[test]
    fn shots_only_real_images() {
        let d = tempfile::tempdir().unwrap();
        let task = test_artifact_dir(d.path(), "p 1", Some("t1"));
        std::fs::create_dir_all(task.join("sub")).unwrap();
        std::fs::write(task.join("a.png"), [0x89, 0x50, 0x4e, 0x47, 1, 2]).unwrap();
        std::fs::write(task.join("sub").join("b.jpg"), [0xff, 0xd8, 0xff]).unwrap();
        std::fs::write(task.join("fake.png"), b"not an image").unwrap();
        let shots = list_test_shots(d.path(), "p 1", 12);
        assert_eq!(shots.len(), 2);
        assert!(list_test_shots(d.path(), "other", 12).is_empty());
        assert_eq!(clean_test_artifacts(d.path(), None, crate::util::now_ms() + TEST_ARTIFACT_TTL_MS * 2, TEST_ARTIFACT_TTL_MS, TEST_ARTIFACT_MAX_BYTES), 1);
    }
}
