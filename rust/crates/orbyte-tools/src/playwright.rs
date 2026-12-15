//! Playwright Test extension: lists and runs the project's own `@playwright/test` and parses its JSON reporter.
use crate::NodeDeps;
use once_cell::sync::Lazy;
use orbyte_core::process::{run, RunOpts};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::Duration;

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PlaywrightRequest {
    pub list: bool,
    #[serde(default)]
    pub file: Option<String>,
    #[serde(default)]
    pub line: Option<i64>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct PwTest {
    pub file: String,
    pub line: serde_json::Number,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ms: Option<serde_json::Number>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct PlaywrightResult {
    pub available: bool,
    pub tests: Vec<PwTest>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl PlaywrightResult {
    pub fn unavailable() -> Self {
        Self { available: false, tests: vec![], error: None }
    }
}

static ANSI: Lazy<Regex> = Lazy::new(|| Regex::new("\u{1b}\\[[0-9;]*m").unwrap());
static SPEC_FILE: Lazy<Regex> = Lazy::new(|| Regex::new(r"\.(spec|test)\.[cm]?[jt]sx?$").unwrap());
static DRIVE_OR_ROOT: Lazy<Regex> = Lazy::new(|| Regex::new(r"^([A-Za-z]:|[\\/])").unwrap());

fn js_string(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(v) => v.to_string(),
    }
}
/// `Number(x)` as JSON: whole numbers stay integers (NaN becomes 0).
fn js_number(v: Option<&Value>) -> serde_json::Number {
    let f = js_number_f64(v);
    if f.fract() == 0.0 && f.abs() < 9.0e15 {
        serde_json::Number::from(f as i64)
    } else {
        serde_json::Number::from_f64(f).unwrap_or_else(|| 0.into())
    }
}
fn js_number_f64(v: Option<&Value>) -> f64 {
    match v {
        None | Some(Value::Null) => 0.0,
        Some(Value::Number(n)) => n.as_f64().unwrap_or(0.0),
        Some(Value::String(s)) => s.trim().parse().unwrap_or(0.0),
        Some(Value::Bool(b)) => f64::from(u8::from(*b)),
        _ => 0.0,
    }
}
fn arr<'a>(o: &'a Value, k: &str) -> &'a [Value] {
    o.get(k).and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[])
}

/// Playwright's JSON reporter output (from --list or a run) as a flat list of tests. Pure.
pub fn parse_playwright_json(out: &str) -> Vec<PwTest> {
    let Some(start) = out.find('{') else { return vec![] };
    let Ok(data) = serde_json::from_str::<Value>(&out[start..]) else { return vec![] };
    let mut tests = Vec::new();
    for s in arr(&data, "suites") {
        walk(s, &[], &mut tests);
    }
    tests
}

fn walk(suite: &Value, prefix: &[String], tests: &mut Vec<PwTest>) {
    for spec in arr(suite, "specs") {
        let runs: Vec<&Value> = arr(spec, "tests").iter().flat_map(|t| arr(t, "results")).collect();
        let last = runs.last();
        let err = last.and_then(|l| l.get("error")).and_then(|e| e.get("message")).and_then(Value::as_str).filter(|m| !m.is_empty());
        let mut title: Vec<String> = prefix.to_vec();
        title.push(js_string(spec.get("title")));
        tests.push(PwTest {
            file: js_string(spec.get("file")),
            line: js_number(spec.get("line")),
            title: title.into_iter().filter(|t| !t.is_empty()).collect::<Vec<_>>().join(" › "),
            status: last.map(|l| js_string(l.get("status"))),
            ms: last.map(|l| js_number(l.get("duration"))),
            error: err.map(|m| ANSI.replace_all(m, "").chars().take(4000).collect()),
        });
        if tests.len() >= 2000 {
            return;
        }
    }
    for s in arr(suite, "suites") {
        let title = js_string(s.get("title"));
        if SPEC_FILE.is_match(&title) {
            walk(s, prefix, tests);
        } else {
            let mut p = prefix.to_vec();
            p.push(title);
            walk(s, &p, tests);
        }
    }
}

pub async fn run_playwright(deps: &NodeDeps, target: &PlaywrightRequest) -> PlaywrightResult {
    let cli = deps.root.join("node_modules").join("@playwright").join("test").join("cli.js");
    let (true, Some(node)) = (cli.exists(), deps.node.as_ref()) else { return PlaywrightResult::unavailable() };
    if target.file.as_ref().is_some_and(|f| f.chars().count() > 1024) || target.line.is_some_and(|l| l < 1) {
        return PlaywrightResult { available: true, tests: vec![], error: Some("Invalid test file.".into()) };
    }
    if let Some(f) = &target.file {
        if crate::has_parent_segment(f) || DRIVE_OR_ROOT.is_match(f) {
            return PlaywrightResult { available: true, tests: vec![], error: Some("Invalid test file.".into()) };
        }
    }
    let mut args = vec![cli.to_string_lossy().into_owned(), "test".into(), "--reporter=json".into()];
    if target.list {
        args.push("--list".into());
    }
    if let Some(f) = &target.file {
        args.push(match target.line {
            Some(l) => format!("{f}:{l}"),
            None => f.clone(),
        });
    }
    let opts = RunOpts {
        cwd: Some(deps.root.clone()),
        env_remove: crate::env_not_allowed(),
        env: vec![("FORCE_COLOR".into(), "0".into())],
        timeout: if target.list { Duration::from_secs(60) } else { Duration::from_secs(15 * 60) },
        max_output: 20 * 1024 * 1024,
        stdin: None,
    };
    let res = match run(&node.to_string_lossy(), &args, &opts, None).await {
        Ok(r) => r,
        Err(e) => return PlaywrightResult { available: true, tests: vec![], error: Some(e.to_string().chars().take(400).collect()) },
    };
    let tests = parse_playwright_json(&res.stdout);
    if tests.is_empty() && res.code != Some(0) {
        let error = if res.timed_out { "The test run timed out.".to_string() } else { crate::first_line(&res.stderr, "Playwright failed.", 400) };
        return PlaywrightResult { available: true, tests, error: Some(error) };
    }
    PlaywrightResult { available: true, tests, error: None }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn flattens_playwright_json_suites_with_results_and_errors() {
        let j = json!({
            "suites": [{ "title": "a.spec.ts", "specs": [], "suites": [{ "title": "login", "specs": [{ "title": "works", "file": "a.spec.ts", "line": 4, "tests": [{ "results": [{ "status": "failed", "duration": 12, "error": { "message": "\u{1b}[31mexpected 1\u{1b}[0m" } }] }] }] }] }]
        });
        let got = parse_playwright_json(&format!("Running…\n{j}"));
        assert_eq!(got, vec![PwTest { file: "a.spec.ts".into(), line: 4.into(), title: "login › works".into(), status: Some("failed".into()), ms: Some(12.into()), error: Some("expected 1".into()) }]);
        assert_eq!(serde_json::to_value(&got[0]).unwrap(), json!({ "file": "a.spec.ts", "line": 4, "title": "login › works", "status": "failed", "ms": 12, "error": "expected 1" }));
        assert_eq!(parse_playwright_json("garbage"), vec![]);
    }

    #[test]
    fn listed_tests_have_no_status() {
        let j = json!({ "suites": [{ "title": "x.test.ts", "specs": [{ "title": "t", "file": "x.test.ts", "line": 2, "tests": [{ "results": [] }] }] }] });
        let got = parse_playwright_json(&j.to_string());
        assert_eq!(serde_json::to_value(&got).unwrap(), json!([{ "file": "x.test.ts", "line": 2, "title": "t" }]));
    }

    #[tokio::test]
    async fn unavailable_without_playwright_and_rejects_escaping_files() {
        let d = tempfile::tempdir().unwrap();
        let deps = NodeDeps { root: d.path().to_path_buf(), node: Some("node".into()) };
        assert_eq!(run_playwright(&deps, &PlaywrightRequest { list: true, file: None, line: None }).await, PlaywrightResult::unavailable());
        let cli = d.path().join("node_modules/@playwright/test");
        std::fs::create_dir_all(&cli).unwrap();
        std::fs::write(cli.join("cli.js"), "").unwrap();
        for f in ["../x.spec.ts", "C:/x.spec.ts", "/x.spec.ts"] {
            let r = run_playwright(&deps, &PlaywrightRequest { list: false, file: Some(f.into()), line: None }).await;
            assert_eq!(r.error.as_deref(), Some("Invalid test file."), "{f}");
        }
    }

    #[tokio::test]
    async fn runs_the_projects_cli_with_node_and_parses_its_output() {
        let Some(node) = orbyte_core::process::which("node") else { return };
        let d = tempfile::tempdir().unwrap();
        let cli = d.path().join("node_modules/@playwright/test");
        std::fs::create_dir_all(&cli).unwrap();
        // A stand-in cli.js that echoes its argv inside Playwright-shaped JSON.
        std::fs::write(cli.join("cli.js"), "const a=process.argv.slice(2).join(' ');console.log('noise');console.log(JSON.stringify({suites:[{title:'a.spec.ts',specs:[{title:a,file:'a.spec.ts',line:1,tests:[]}]}]}));").unwrap();
        let deps = NodeDeps { root: d.path().to_path_buf(), node: Some(node) };
        let r = run_playwright(&deps, &PlaywrightRequest { list: true, file: Some("a.spec.ts".into()), line: Some(3) }).await;
        assert_eq!(r.error, None);
        assert_eq!(r.tests[0].title, "test --reporter=json --list a.spec.ts:3");
        std::fs::write(cli.join("cli.js"), "console.error('\\nBoom: config');process.exit(1)").unwrap();
        let r = run_playwright(&deps, &PlaywrightRequest { list: false, file: None, line: None }).await;
        assert_eq!(r.error.as_deref(), Some("Boom: config"));
    }
}
