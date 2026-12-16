//! ESLint extension: runs the open project's own ESLint (node_modules/eslint) on one file's current text and returns
//! its problems. This executes code from the project (ESLint, its config and plugins), so the channel is a write and
//! the extension is off until the user turns it on. Only the project's local ESLint is used; nothing is installed.
use crate::NodeDeps;
use orbyte_core::process::{run, RunOpts};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::Duration;

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LintRequest {
    pub path: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LintProblem {
    pub line: u64,
    pub column: u64,
    pub end_line: u64,
    pub end_column: u64,
    pub severity: u8,
    pub message: String,
    pub rule_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct LintResult {
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub problems: Vec<LintProblem>,
}

impl LintResult {
    pub fn unavailable() -> Self {
        Self { available: false, error: None, problems: vec![] }
    }
}

/// ESLint's --format json output for one file, as problems. Bad output gives []. Pure.
pub fn parse_eslint_json(out: &str) -> Vec<LintProblem> {
    let Ok(data) = serde_json::from_str::<Value>(out) else { return vec![] };
    let msgs = data.as_array().and_then(|a| a.first()).and_then(|f| f.get("messages")).and_then(Value::as_array).cloned().unwrap_or_default();
    let num = |v: Option<&Value>, d: u64| -> u64 {
        match v.and_then(Value::as_f64) {
            Some(x) if x.is_finite() && x > 0.0 => x.floor() as u64,
            _ => d,
        }
    };
    msgs.iter()
        .take(500)
        .filter_map(|m| m.as_object())
        .map(|o| {
            let line = num(o.get("line"), 1);
            let column = num(o.get("column"), 1);
            let message = match o.get("message") {
                None | Some(Value::Null) => String::new(),
                Some(Value::String(s)) => s.clone(),
                Some(v) => v.to_string(),
            };
            LintProblem {
                line,
                column,
                end_line: num(o.get("endLine"), line),
                end_column: num(o.get("endColumn"), column + 1),
                severity: if o.get("severity").and_then(Value::as_f64) == Some(2.0) { 2 } else { 1 },
                message: message.chars().take(500).collect(),
                rule_id: o.get("ruleId").and_then(Value::as_str).map(|s| s.chars().take(100).collect()),
            }
        })
        .collect()
}

pub async fn run_eslint(deps: &NodeDeps, rel: &str, text: &str) -> LintResult {
    let bin = deps.root.join("node_modules").join("eslint").join("bin").join("eslint.js");
    let (true, Some(node)) = (bin.exists(), deps.node.as_ref()) else { return LintResult::unavailable() };
    let args = [bin.to_string_lossy().into_owned(), "--format".into(), "json".into(), "--stdin".into(), "--stdin-filename".into(), rel.to_string()];
    let opts = RunOpts { cwd: Some(deps.root.clone()), env_remove: crate::env_not_allowed(), env: vec![], stdin: Some(text.as_bytes().to_vec()), timeout: Duration::from_secs(30), max_output: 4 * 1024 * 1024 };
    let res = match run(&node.to_string_lossy(), &args, &opts, None).await {
        Ok(r) => r,
        Err(e) => return LintResult { available: true, error: Some(e.to_string().chars().take(300).collect()), problems: vec![] },
    };
    // Exit 1 = lint problems found (normal); 2 = ESLint itself failed (config error).
    if res.code == Some(2) || res.timed_out {
        let error = if res.timed_out { "ESLint timed out.".to_string() } else { crate::first_line(&res.stderr, "ESLint failed.", 300) };
        return LintResult { available: true, error: Some(error), problems: vec![] };
    }
    LintResult { available: true, error: None, problems: parse_eslint_json(res.stdout.trim()) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn maps_messages_to_problems_with_defaults_for_missing_ranges() {
        let out = json!([{ "filePath": "a.js", "messages": [{ "line": 3, "column": 5, "endLine": 3, "endColumn": 9, "severity": 2, "message": "'x' is not defined.", "ruleId": "no-undef" }, { "line": 1, "severity": 1, "message": "Unexpected console", "ruleId": null }] }]);
        let got = parse_eslint_json(&out.to_string());
        assert_eq!(serde_json::to_value(&got).unwrap(), json!([
            { "line": 3, "column": 5, "endLine": 3, "endColumn": 9, "severity": 2, "message": "'x' is not defined.", "ruleId": "no-undef" },
            { "line": 1, "column": 1, "endLine": 1, "endColumn": 2, "severity": 1, "message": "Unexpected console", "ruleId": null },
        ]));
    }

    #[test]
    fn returns_nothing_for_output_that_is_not_eslint_json() {
        assert!(parse_eslint_json("Oops").is_empty());
        assert!(parse_eslint_json("{}").is_empty());
    }

    #[tokio::test]
    async fn runs_the_projects_eslint_with_stdin() {
        let Some(node) = orbyte_core::process::which("node") else { return };
        let d = tempfile::tempdir().unwrap();
        let bin = d.path().join("node_modules/eslint/bin");
        std::fs::create_dir_all(&bin).unwrap();
        // A stand-in eslint.js: reports the stdin length and the filename it was given, exit 1 like real ESLint.
        std::fs::write(bin.join("eslint.js"), "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const f=process.argv[process.argv.indexOf('--stdin-filename')+1];console.log(JSON.stringify([{messages:[{line:s.length,column:2,severity:2,message:f,ruleId:'r'}]}]));process.exit(1)});").unwrap();
        let deps = NodeDeps { root: d.path().to_path_buf(), node: Some(node.clone()) };
        let r = run_eslint(&deps, "src/a.js", "abcd").await;
        assert_eq!(r.error, None);
        assert_eq!(r.problems, vec![LintProblem { line: 4, column: 2, end_line: 4, end_column: 3, severity: 2, message: "src/a.js".into(), rule_id: Some("r".into()) }]);
        std::fs::write(bin.join("eslint.js"), "console.error('Oops! config broken');process.exit(2)").unwrap();
        let r = run_eslint(&deps, "a.js", "").await;
        assert_eq!(r.error.as_deref(), Some("Oops! config broken"));
    }

    #[tokio::test]
    async fn handler_refuses_paths_outside_the_project() {
        let d = tempfile::tempdir().unwrap();
        let mut r = orbyte_core::Router::new();
        crate::register(&mut r);
        let s = orbyte_core::Services::for_tests();
        s.set_root("default", Some(d.path().to_path_buf()));
        for p in ["../a.js", "C:\\a.js", "/a.js"] {
            let v = r.dispatch(&s, "lint:eslint", true, json!({ "path": p, "text": "x" })).await;
            assert_eq!(v, json!({ "ok": true, "data": { "available": false, "problems": [] } }), "{p}");
        }
        // No ESLint in the project: not available.
        let v = r.dispatch(&s, "lint:eslint", true, json!({ "path": "a.js", "text": "x" })).await;
        assert_eq!(v["data"]["available"], false);
    }
}
