//! Antigravity CLI (`agy`) adapter (providers/agent-cli.ts). Runs `agy -p <text> --output-format stream-json` and
//! parses its NDJSON events (init / step_update / result).
//!
//! Boundaries: Orbyte never reads or stores the CLI's login; in api-key mode the stored key goes into the child's
//! environment only. No --mode, --sandbox or --dangerously-skip-permissions is ever passed: file changes come back as a
//! patch proposal for the ApprovalBroker. All CLI output is untrusted; the runtime validates it as a ModelTurn.
use super::schema::{AgentCliMode, AgentCliTarget};
use super::turn::*;
use crate::agent::hints::{antigravity_tool_lines, extract_open_markers, extract_point_markers, needs_orbyte_tools, ANTIGRAVITY_TOOL_NOTE};
use crate::agent::runtime::{ModelClient, NextInput};
use crate::stream::{allow_list_env, process_env, spawn_stream, which_cli, CliPath, StreamOpts};
use crate::util::{now_ms, take};
use once_cell::sync::Lazy;
use orbyte_core::{redact::REDACTOR, AppError, AppResult, CancellationToken, ErrorCode};
use parking_lot::Mutex;
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::time::Duration;

const MAX_PROMPT_CHARS: usize = 24_000;
static OK_STATUS: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^(OK|SUCCESS|SUCCEEDED|COMPLETE|COMPLETED|DONE|FINISHED?)$").unwrap());
static SLUG_HAS_EFFORT: Lazy<Regex> = Lazy::new(|| Regex::new(r"-(low|medium|high|xhigh)$").unwrap());
static SIGN_IN: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)authentication required|not (logged|signed) in|sign in").unwrap());
static WS: Lazy<Regex> = Lazy::new(|| Regex::new(r"\s+").unwrap());

pub fn slug_has_effort(model: Option<&str>) -> bool {
    SLUG_HAS_EFFORT.is_match(model.unwrap_or(""))
}

pub const ENVELOPE: &str = "You are Antigravity, a coding assistant inside Orbyte IDE. Do not edit files or run commands yourself. The user can switch this chat between you and Claude Code (Anthropic's coding agent); you cannot message it directly.
Reply with exactly one JSON object and nothing else.
To answer or explain: {\"type\":\"final\",\"message\":\"...\"} where message is your reply written directly to the user, as in a chat (Markdown is fine), never a third-person summary of what you did.
To propose file changes: {\"type\":\"patch\",\"message\":\"...\",\"ops\":[{\"path\":\"relative/path\",\"search\":\"exact existing text\",\"replace\":\"new text\"}]}
Use at most 20 ops. \"search\" must match the current file text exactly. Never use absolute paths or \"..\".
To create a new file use an empty \"search\" (\"\") and put the whole file in \"replace\".
When the task asks you to create or change something, propose the patch now with sensible defaults (for example a self-contained index.html with inline CSS). Do not ask for requirements first and do not answer with an offer to help.";

/// Best-effort one-line summary of a step_update payload.
pub fn step_text(o: &Map<String, Value>) -> String {
    let pick = |k: &str| o.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    let label = ["description", "summary", "title", "text", "message", "step", "name"].iter().map(|k| pick(k)).find(|s| !s.is_empty()).unwrap_or_default();
    let kind = ["tool", "tool_name", "step_type", "kind", "status"].iter().map(|k| pick(k)).find(|s| !s.is_empty()).unwrap_or_default();
    let target = o.get("tool_info").and_then(|i| i.get("parameters")).and_then(|p| p.get("Path")).and_then(Value::as_str).map(|p| crate::util::take_last(p, 120)).unwrap_or_default();
    let parts: Vec<String> = [if !kind.is_empty() && kind != label { kind } else { String::new() }, if label.is_empty() { target } else { label }].into_iter().filter(|s| !s.is_empty()).collect();
    let text = parts.join(": ");
    if !text.is_empty() {
        return text;
    }
    match o.get("step_index").and_then(Value::as_f64) {
        Some(i) => {
            let st = pick("state");
            format!("Step {}{}", fmt_num(i), if st.is_empty() { String::new() } else { format!(" ({})", st.to_lowercase()) })
        }
        None => String::new(),
    }
}

fn fmt_num(n: f64) -> String {
    if n.fract() == 0.0 {
        format!("{}", n as i64)
    } else {
        n.to_string()
    }
}

pub struct AgentCliDeps {
    pub target: AgentCliTarget,
    pub effort: Option<String>,
    /// The stored key (api-key mode), read once per task by the caller.
    pub api_key: Option<String>,
    pub resolve: Option<Resolve>,
    pub cwd: Option<PathBuf>,
    pub add_dirs: Vec<String>,
    pub lean: bool,
    pub base_env: Option<Vec<(String, String)>>,
    pub pass_env: Vec<Regex>,
    pub on_run: Option<OnRun>,
    pub on_step: Option<OnStep>,
    pub on_open_file: Option<OnOpenFile>,
    pub on_point_at: Option<OnPointAt>,
}
impl AgentCliDeps {
    pub fn new(target: AgentCliTarget) -> Self {
        Self { target, effort: None, api_key: None, resolve: None, cwd: None, add_dirs: vec![], lean: false, base_env: None, pass_env: vec![], on_run: None, on_step: None, on_open_file: None, on_point_at: None }
    }
}

pub struct AgentCliClient {
    deps: AgentCliDeps,
    sessions: Mutex<HashMap<String, (String, usize)>>,
}

impl AgentCliClient {
    pub fn new(deps: AgentCliDeps) -> Self {
        Self { deps, sessions: Mutex::new(HashMap::new()) }
    }

    fn child_env(&self, key: Option<&str>) -> Vec<(String, String)> {
        let base = self.deps.base_env.clone().unwrap_or_else(process_env);
        let mut out = allow_list_env(&base, &self.deps.pass_env);
        if self.deps.target.mode == AgentCliMode::ApiKey {
            if let Some(k) = key {
                out.push(("GEMINI_API_KEY".into(), k.into()));
            }
        }
        if self.deps.target.mode == AgentCliMode::Adc {
            out.push(("AGY_ADC_AUTH".into(), "true".into()));
        }
        out
    }
}

fn scrub(s: &str, key: Option<&str>) -> String {
    let s = match key {
        Some(k) if !k.is_empty() => s.replace(k, "[redacted]"),
        _ => s.to_string(),
    };
    take(&WS.replace_all(&REDACTOR.redact(&s), " "), 300)
}

#[async_trait::async_trait]
impl ModelClient for AgentCliClient {
    async fn next(&self, input: NextInput, cancel: &CancellationToken) -> AppResult<Value> {
        let d = &self.deps;
        if cancel.is_cancelled() {
            return Ok(cancelled_turn());
        }
        let cli: CliPath = match &d.resolve {
            Some(r) => r(),
            None => which_cli("agy").map(|file| CliPath { file, prefix_args: vec![] }),
        }
        .ok_or_else(|| AppError::new(ErrorCode::ProviderFailed, "The Antigravity CLI (agy) was not found on PATH. Install it and sign in first."))?;
        let key = d.api_key.as_deref();
        if d.target.mode == AgentCliMode::ApiKey && key.map(str::is_empty).unwrap_or(true) {
            return Err(AppError::new(ErrorCode::ProviderFailed, "No API key is stored for this provider."));
        }
        let task_id = input.task_id.clone();
        let session = task_id.as_ref().and_then(|t| self.sessions.lock().get(t).cloned());
        let text = match &session {
            Some((_, sent)) => {
                let new: Vec<String> = input.history.iter().skip(*sent).cloned().collect();
                format!("Continue the task. New information:\n{}\n\nReply with the same JSON format.", if new.is_empty() { "(none)".to_string() } else { new.join("\n\n") })
            }
            None => first_prompt(&format!("{ENVELOPE}{}", antigravity_tool_lines(&input.prompt)), &workspace_hint(d.cwd.as_deref()), &input.prompt, &input.history),
        };
        if text.encode_utf16().count() > MAX_PROMPT_CHARS {
            return Err(AppError::new(ErrorCode::TooLarge, "The prompt is too large for the CLI"));
        }
        let mut args: Vec<String> = cli.prefix_args.clone();
        args.extend(["-p".into(), text.clone(), "--output-format".into(), "stream-json".into()]);
        if let Some(m) = &d.target.model {
            args.extend(["--model".into(), m.clone()]);
        }
        if let Some(e) = &d.effort {
            if !slug_has_effort(d.target.model.as_deref()) {
                args.extend(["--effort".into(), e.clone()]);
            }
        }
        for dir in &d.add_dirs {
            args.extend(["--add-dir".into(), dir.clone()]);
        }
        if d.lean {
            args.push("--disable-slash-commands".into());
        }
        if let Some((cid, _)) = &session {
            args.extend(["--conversation".into(), cid.clone()]);
        }

        let mut conversation_id: Option<String> = session.as_ref().map(|s| s.0.clone());
        let mut response: Option<String> = None;
        let mut failure: Option<String> = None;
        let mut events = 0usize;
        let mut notes: Vec<String> = vec![];
        let mut usage: Option<UsageEvent> = None;
        let started = now_ms();
        let on_line = |line: &str| {
            let Ok(ev) = serde_json::from_str::<Value>(line) else {
                if !line.trim().is_empty() {
                    notes.push(take(line.trim(), 300));
                }
                if notes.len() > 5 {
                    notes.remove(0);
                }
                return;
            };
            let Value::Object(top) = ev else { return };
            events += 1;
            let ev_name = top.get("event").or_else(|| top.get("type")).map(|v| match v {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            });
            let mut o = top.clone();
            if let Some(Value::Object(nested)) = ev_name.as_ref().and_then(|n| top.get(n)) {
                for (k, v) in nested {
                    o.insert(k.clone(), v.clone());
                }
            }
            if let Some(cid) = o.get("conversation_id").and_then(Value::as_str) {
                if SAFE_ID.is_match(cid) {
                    conversation_id = Some(cid.to_string());
                }
            }
            let is = |n: &str| o.get("event").and_then(Value::as_str) == Some(n) || o.get("type").and_then(Value::as_str) == Some(n);
            if is("step_update") {
                let t = step_text(&o);
                if !t.is_empty() {
                    if let Some(f) = &d.on_step {
                        f(StepEvent { task_id: task_id.clone(), text: scrub(&t, key), code: None, partial: false });
                    }
                }
            }
            if is("result") {
                if let Some(Value::Object(u)) = o.get("usage") {
                    let mut ue = UsageEvent::new("agy", now_ms());
                    ue.input_tokens = num(u.get("input_tokens"));
                    ue.output_tokens = num(u.get("output_tokens"));
                    usage = Some(ue);
                }
                let status = o.get("status").and_then(Value::as_str).unwrap_or("");
                let err = o.get("error").map(|e| !matches!(e, Value::Null | Value::Bool(false)) && e != &json!("") && e != &json!(0)).unwrap_or(false);
                if err || (!status.is_empty() && !OK_STATUS.is_match(status)) {
                    failure = Some(if status.is_empty() { "ERROR".into() } else { status.into() });
                } else if let Some(r) = o.get("response").and_then(Value::as_str) {
                    response = Some(r.to_string());
                }
            }
        };
        let res = spawn_stream(
            &cli.file,
            &args,
            StreamOpts { cwd: d.cwd.as_deref(), env: self.child_env(key), timeout: Duration::from_millis(d.target.timeout_ms), cancel: Some(cancel), input: None, max_bytes: 10 * 1024 * 1024 },
            on_line,
        )
        .await;
        let report = |status: &'static str, conversation_id: &Option<String>, events: usize, usage: &Option<UsageEvent>| {
            if let Some(f) = &d.on_run {
                f(RunReport { task_id: task_id.clone(), kind: None, effort: None, mode: d.target.mode.as_str(), model: d.target.model.clone(), conversation_id: conversation_id.clone(), status, duration_ms: now_ms() - started, events, cli: None, usage: usage.clone() });
            }
        };
        let res = match res {
            Ok(r) => r,
            Err(e) => {
                report("failed", &conversation_id, events, &usage);
                return Err(AppError::new(ErrorCode::ProviderFailed, format!("The Antigravity CLI could not be started: {}", scrub(&e.to_string(), key))));
            }
        };
        if res.cancelled || res.timed_out {
            self.sessions.lock().remove(task_id.as_deref().unwrap_or(""));
        }
        if res.cancelled {
            report("cancelled", &conversation_id, events, &usage);
            return Ok(cancelled_turn());
        }
        if res.timed_out {
            report("timeout", &conversation_id, events, &usage);
            return Err(AppError::new(ErrorCode::ProviderFailed, format!("The Antigravity CLI timed out after {}s", (d.target.timeout_ms as f64 / 1000.0).round())));
        }
        if res.truncated {
            report("failed", &conversation_id, events, &usage);
            return Err(AppError::new(ErrorCode::ProviderFailed, "The Antigravity CLI produced too much output"));
        }
        if failure.is_some() || res.code != Some(0) || response.is_none() {
            report("failed", &conversation_id, events, &usage);
            let diag = format!("{} {}", res.stderr_tail, notes.join(" "));
            let joined = notes.join(" ");
            let err = scrub(if res.stderr_tail.is_empty() { &joined } else { &res.stderr_tail }, key);
            let hint = if SIGN_IN.is_match(&diag) { " It is not signed in: run `agy` once in a terminal and sign in." } else { "" };
            let code = res.code.map(|c| c.to_string()).unwrap_or_else(|| "none".into());
            let st = failure.as_ref().map(|f| format!(", status {}", scrub(f, key))).unwrap_or_default();
            return Err(AppError::new(ErrorCode::ProviderFailed, format!("The Antigravity CLI did not return a result (exit {code}{st}).{hint}{}", if err.is_empty() { String::new() } else { format!(" {err}") })));
        }
        if let (Some(t), Some(c)) = (&task_id, &conversation_id) {
            self.sessions.lock().insert(t.clone(), (c.clone(), input.history.len()));
        }
        let mut turn = extract_turn(response.as_deref().unwrap_or(""), false)?;
        if is_empty_turn(&turn) {
            report("failed", &conversation_id, events, &usage);
            return Err(AppError::new(ErrorCode::ProviderFailed, "The Antigravity CLI returned an empty reply. Try again or rephrase the task."));
        }
        report("ok", &conversation_id, events, &usage);
        let first = session.is_none();
        if let Some(msg) = turn.get("message").and_then(Value::as_str).map(str::to_string) {
            if msg.contains("[[point:") {
                let (message, points) = extract_point_markers(&msg);
                for p in points {
                    if let Some(f) = &d.on_point_at {
                        f(p);
                    }
                }
                turn["message"] = json!(if message.is_empty() { "Pointed it out on screen.".to_string() } else { message });
            }
        }
        if let Some(msg) = turn.get("message").and_then(Value::as_str).map(str::to_string) {
            if msg.contains("[[open:") {
                let (message, refs) = extract_open_markers(&msg);
                for r in refs {
                    if let Some(f) = &d.on_open_file {
                        f(r);
                    }
                }
                turn["message"] = json!(if message.is_empty() { "Opened it in the Code tab.".to_string() } else { message.clone() });
                if first && needs_orbyte_tools(&input.prompt) && !message.contains(ANTIGRAVITY_TOOL_NOTE) {
                    turn["message"] = json!(format!("{}\n\n{ANTIGRAVITY_TOOL_NOTE}", message.trim_end()));
                }
                return Ok(turn);
            }
            if first && needs_orbyte_tools(&input.prompt) && !msg.contains(ANTIGRAVITY_TOOL_NOTE) {
                turn["message"] = json!(format!("{}\n\n{ANTIGRAVITY_TOOL_NOTE}", msg.trim_end()));
            }
        }
        Ok(turn)
    }
}

/// Node-script fakes of the CLIs, shared by the adapter and task-runner tests.
#[cfg(test)]
pub(crate) mod fake {
    use super::*;
    use std::path::Path;

    pub fn node() -> Option<PathBuf> {
        which_cli("node").or_else(|| Some(PathBuf::from(r"C:\Program Files\nodejs\node.exe")).filter(|p| p.is_file()))
    }

    pub struct Fake {
        #[allow(dead_code)]
        pub dir: tempfile::TempDir,
        pub log: PathBuf,
        pub resolve: Resolve,
        pub base_env: Vec<(String, String)>,
    }
    impl Fake {
        pub fn calls(&self) -> Vec<Value> {
            std::fs::read_to_string(&self.log).unwrap_or_default().lines().filter(|l| !l.is_empty()).map(|l| serde_json::from_str(l).unwrap()).collect()
        }
        pub fn args(&self, i: usize) -> Vec<String> {
            self.calls()[i]["args"].as_array().unwrap().iter().map(|a| a.as_str().unwrap().to_string()).collect()
        }
    }

    /// Returns None (test skipped) when Node is not installed.
    pub fn setup(script: &str, mode_var: &str, mode: &str, extra_env: &[(&str, &str)]) -> Option<Fake> {
        let Some(node) = node() else {
            eprintln!("SKIPPED: Node.js not found; fake CLI test not run");
            return None;
        };
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("fake.js");
        let log = dir.path().join("log.ndjson");
        std::fs::write(&file, script).unwrap();
        std::fs::write(&log, "").unwrap();
        let mut base_env = process_env();
        base_env.push((mode_var.into(), mode.into()));
        base_env.push(("FAKE_LOG".into(), log.to_string_lossy().into_owned()));
        for (k, v) in extra_env {
            base_env.push((k.to_string(), v.to_string()));
        }
        let f = file.to_string_lossy().into_owned();
        let resolve: Resolve = std::sync::Arc::new(move || Some(CliPath { file: node.clone(), prefix_args: vec![f.clone()] }));
        Some(Fake { dir, log, resolve, base_env })
    }

    pub fn fake_regex() -> Vec<Regex> {
        vec![Regex::new("^FAKE_").unwrap()]
    }

    #[allow(dead_code)]
    pub fn exists(p: &Path) -> bool {
        p.exists()
    }
}

#[cfg(test)]
mod tests {
    use super::fake::*;
    use super::*;
    use crate::providers::schema::parse_agent_cli_target;
    use std::sync::Arc;

    const FAKE: &str = r#"
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ args, env: {
  GEMINI_API_KEY: process.env.GEMINI_API_KEY ?? null, GOOGLE_API_KEY: process.env.GOOGLE_API_KEY ?? null,
  AGY_ADC_AUTH: process.env.AGY_ADC_AUTH ?? null, ORBYTE_X: process.env.ORBYTE_X ?? null } }) + '\n');
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const mode = process.env.FAKE_AGY;
const cid = args.includes('--conversation') ? args[args.indexOf('--conversation') + 1] : 'conv-1';
if (mode === 'ok') {
  out({ type: 'init', conversation_id: cid });
  process.stdout.write('not json diagnostics\n');
  out({ type: 'step_update', conversation_id: cid });
  out({ type: 'result', conversation_id: cid, status: 'SUCCESS', response: '```json\n{"type":"final","message":"hi"}\n```' });
} else if (mode === 'real') {
  out({ event: 'init', conversation_id: cid, init: { cwd: 'x' } });
  out({ event: 'step_update', step_update: { conversation_id: cid, step_index: 1, state: 'ACTIVE', text_delta: 'x' } });
  out({ event: 'result', result: { conversation_id: cid, status: 'SUCCESS', response: '{"type":"final","message":"real"}\n' } });
} else if (mode === 'open') {
  out({ type: 'result', conversation_id: cid, status: 'SUCCESS', response: JSON.stringify({ type: 'final', message: 'The toolbar is rendered in EditorPane.\n[[open:src/EditorPane.tsx#L10-20]]\n[[open:../../etc/passwd]]' }) });
} else if (mode === 'point') {
  out({ type: 'result', conversation_id: cid, status: 'SUCCESS', response: JSON.stringify({ type: 'final', message: 'The Board is the tab at the top right.\n[[point:board-tab|Open boards here]]\n[[point:not-a-target]] [[point:settings-button]]' }) });
} else if (mode === 'empty') {
  out({ type: 'result', conversation_id: cid, status: 'SUCCESS', response: '   ' });
} else if (mode === 'auth') {
  process.stderr.write('Error: authentication required. key=' + (process.env.GEMINI_API_KEY ?? '') + '\n');
  process.exit(1);
} else if (mode === 'error') {
  out({ type: 'result', status: 'ERROR', error: 'boom' });
} else if (mode === 'flood') {
  const big = 'x'.repeat(65536);
  const t = setInterval(() => process.stdout.write(big + '\n'), 1);
} else if (mode === 'hang') {
  out({ type: 'init', conversation_id: cid });
  setInterval(() => {}, 1000);
}
"#;

    fn agy(mode: &str) -> Option<Fake> {
        setup(FAKE, "FAKE_AGY", mode, &[("GOOGLE_API_KEY", "ambient"), ("GEMINI_API_KEY", "ambient"), ("ORBYTE_X", "leak")])
    }
    fn target(extra: &str) -> AgentCliTarget {
        parse_agent_cli_target(&format!(r#"{{"command":"agy","mode":"login","loginTermsAcknowledged":true{extra}}}"#)).unwrap()
    }
    fn client(f: &Fake, t: AgentCliTarget, tweak: impl FnOnce(&mut AgentCliDeps)) -> AgentCliClient {
        let mut d = AgentCliDeps::new(t);
        d.resolve = Some(f.resolve.clone());
        d.base_env = Some(f.base_env.clone());
        d.pass_env = fake_regex();
        tweak(&mut d);
        AgentCliClient::new(d)
    }
    fn input(task: Option<&str>, prompt: &str, history: &[&str]) -> NextInput {
        NextInput { task_id: task.map(str::to_string), prompt: prompt.into(), history: history.iter().map(|s| s.to_string()).collect() }
    }
    fn live() -> CancellationToken {
        CancellationToken::new()
    }
    fn runs_sink() -> (Arc<Mutex<Vec<RunReport>>>, OnRun) {
        let v = Arc::new(Mutex::new(vec![]));
        let v2 = v.clone();
        (v, Arc::new(move |r| v2.lock().push(r)))
    }
    fn prompt_arg(f: &Fake, i: usize) -> String {
        let a = f.args(i);
        a[a.iter().position(|x| x == "-p").unwrap() + 1].clone()
    }

    #[tokio::test]
    async fn empty_reply_fails_and_prompt_lists_root() {
        let Some(f) = agy("empty") else { return };
        let (runs, on_run) = runs_sink();
        let c = client(&f, target(""), |d| d.on_run = Some(on_run));
        let e = c.next(input(Some("t1"), "build a page", &[]), &live()).await.unwrap_err();
        assert!(e.message.contains("empty reply"));
        assert_eq!(runs.lock()[0].status, "failed");

        let Some(f) = agy("ok") else { return };
        let cwd = tempfile::tempdir().unwrap();
        std::fs::write(cwd.path().join("readme.md"), "x").unwrap();
        let c = client(&f, target(""), |d| d.cwd = Some(cwd.path().to_path_buf()));
        c.next(input(Some("t2"), "build a page", &[]), &live()).await.unwrap();
        let text = prompt_arg(&f, 0);
        assert!(text.contains("empty \"search\""));
        assert!(text.contains("Project root contains: readme.md"));
    }

    #[tokio::test]
    async fn add_dirs() {
        let Some(f) = agy("ok") else { return };
        let c = client(&f, target(""), |d| d.add_dirs = vec!["/tmp/att-1".into(), "/tmp/att-2".into()]);
        c.next(input(Some("ta"), "look", &[]), &live()).await.unwrap();
        let a = f.args(0);
        assert_eq!(a.iter().filter(|x| *x == "--add-dir").count(), 2);
        assert_eq!(a[a.iter().position(|x| x == "--add-dir").unwrap() + 1], "/tmp/att-1");
        let Some(f2) = agy("ok") else { return };
        client(&f2, target(""), |_| {}).next(input(Some("tb"), "look", &[]), &live()).await.unwrap();
        assert!(!f2.args(0).contains(&"--add-dir".to_string()));
    }

    #[tokio::test]
    async fn real_event_shape_and_steps() {
        let Some(f) = agy("real") else { return };
        let (runs, on_run) = runs_sink();
        let steps = Arc::new(Mutex::new(vec![]));
        let s2 = steps.clone();
        let c = client(&f, target(""), |d| {
            d.on_run = Some(on_run);
            d.on_step = Some(Arc::new(move |s| s2.lock().push(s)));
        });
        assert_eq!(c.next(input(Some("t9"), "x", &[]), &live()).await.unwrap(), json!({ "type": "final", "message": "real" }));
        let r0 = runs.lock()[0].clone();
        assert_eq!((r0.status, r0.conversation_id), ("ok", Some("conv-1".into())));
        assert_eq!(steps.lock().iter().map(|s| (s.task_id.clone(), s.text.clone())).collect::<Vec<_>>(), vec![(Some("t9".into()), "Step 1 (active)".into())]);
    }

    #[tokio::test]
    async fn login_mode_env_flags_and_conversation() {
        let Some(f) = agy("ok") else { return };
        let (runs, on_run) = runs_sink();
        let c = client(&f, target(r#","model":"gemini-x""#), |d| d.on_run = Some(on_run));
        assert_eq!(c.next(input(Some("t1"), "do it", &[]), &live()).await.unwrap(), json!({ "type": "final", "message": "hi" }));
        c.next(input(Some("t1"), "do it", &["Applied x"]), &live()).await.unwrap();
        let calls = f.calls();
        assert_eq!(calls[0]["env"], json!({ "GEMINI_API_KEY": null, "GOOGLE_API_KEY": null, "AGY_ADC_AUTH": null, "ORBYTE_X": null }));
        let a = f.args(0);
        for x in ["-p", "--output-format", "stream-json", "--model", "gemini-x"] {
            assert!(a.contains(&x.to_string()));
        }
        assert!(!a.contains(&"--conversation".to_string()));
        let b = f.args(1);
        for call in [&a, &b] {
            for flag in ["--dangerously-skip-permissions", "--mode", "--sandbox"] {
                assert!(!call.contains(&flag.to_string()));
            }
        }
        let i = b.iter().position(|x| x == "--conversation").unwrap();
        assert_eq!(b[i + 1], "conv-1");
        assert!(prompt_arg(&f, 1).contains("Applied x"));
        assert_eq!(runs.lock().iter().map(|r| (r.status, r.conversation_id.clone().unwrap(), r.mode)).collect::<Vec<_>>(), vec![("ok", "conv-1".to_string(), "login"), ("ok", "conv-1".to_string(), "login")]);
    }

    #[tokio::test]
    async fn effort_unless_slug_encodes_it() {
        for (model, expect) in [("gemini-x", true), ("gemini-4-hydrogen", true), ("gemini-4-hydrogen-xhigh", false), ("gemini-4-hydrogen-medium", false), ("gemini-3.8-flash-low", false), ("gpt-oss-high", false)] {
            let Some(f) = agy("ok") else { return };
            let c = client(&f, target(&format!(r#","model":"{model}""#)), |d| d.effort = Some("high".into()));
            c.next(input(Some("t1"), "do it", &[]), &live()).await.unwrap();
            assert_eq!(f.args(0).contains(&"--effort".to_string()), expect, "{model}");
        }
    }

    #[tokio::test]
    async fn auth_modes() {
        let Some(f) = agy("ok") else { return };
        let k = parse_agent_cli_target(r#"{"command":"agy","mode":"api-key"}"#).unwrap();
        client(&f, k.clone(), |d| d.api_key = Some("stored-key".into())).next(input(None, "p", &[]), &live()).await.unwrap();
        client(&f, parse_agent_cli_target(r#"{"command":"agy","mode":"adc"}"#).unwrap(), |_| {}).next(input(None, "p", &[]), &live()).await.unwrap();
        let calls = f.calls();
        assert_eq!(calls[0]["env"]["GEMINI_API_KEY"], "stored-key");
        assert_eq!(calls[0]["env"]["GOOGLE_API_KEY"], Value::Null);
        assert_eq!(calls[0]["env"]["AGY_ADC_AUTH"], Value::Null);
        assert_eq!(calls[1]["env"]["GEMINI_API_KEY"], Value::Null);
        assert_eq!(calls[1]["env"]["AGY_ADC_AUTH"], "true");

        let Some(f) = agy("ok") else { return };
        let e = client(&f, k.clone(), |_| {}).next(input(None, "p", &[]), &live()).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::ProviderFailed);
        assert!(f.calls().is_empty());

        let e = AgentCliClient::new(AgentCliDeps { resolve: Some(Arc::new(|| None)), ..AgentCliDeps::new(target("")) }).next(input(None, "p", &[]), &live()).await.unwrap_err();
        assert!(e.message.contains("not found on PATH"));

        let Some(f) = agy("auth") else { return };
        let e = client(&f, k, |d| d.api_key = Some("sekrit-123".into())).next(input(None, "p", &[]), &live()).await.unwrap_err();
        assert!(e.message.contains("not signed in"), "{}", e.message);
        assert!(!e.message.contains("sekrit-123"));
        assert!(e.message.contains("[redacted]"));
    }

    #[tokio::test]
    async fn error_result_oversized_prompt() {
        let Some(f) = agy("error") else { return };
        let e = client(&f, target(""), |_| {}).next(input(None, "p", &[]), &live()).await.unwrap_err();
        assert!(e.message.contains("status ERROR"), "{}", e.message);
        let Some(f) = agy("ok") else { return };
        let e = client(&f, target(""), |_| {}).next(input(None, &"x".repeat(30_000), &[]), &live()).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::TooLarge);
    }

    #[tokio::test]
    async fn cancel_timeout_flood() {
        let Some(f) = agy("hang") else { return };
        let (runs, on_run) = runs_sink();
        let c = client(&f, target(""), |d| d.on_run = Some(on_run));
        let cancel = CancellationToken::new();
        let c2 = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(500)).await;
            c2.cancel();
        });
        assert_eq!(c.next(input(None, "p", &[]), &cancel).await.unwrap(), cancelled_turn());
        assert_eq!(runs.lock()[0].status, "cancelled");

        let Some(f) = agy("hang") else { return };
        let mut t = target("");
        t.timeout_ms = 800;
        let e = client(&f, t, |_| {}).next(input(None, "p", &[]), &live()).await.unwrap_err();
        assert!(e.message.contains("timed out"));

        let Some(f) = agy("flood") else { return };
        let e = client(&f, target(""), |_| {}).next(input(None, "p", &[]), &live()).await.unwrap_err();
        assert!(e.message.contains("too much output"), "{}", e.message);
    }

    #[tokio::test]
    async fn tool_notes_and_markers() {
        let Some(f) = agy("ok") else { return };
        let turn = client(&f, target(""), |_| {}).next(input(None, "add 'x' to my to-do", &[]), &live()).await.unwrap();
        let text = prompt_arg(&f, 0);
        assert!(text.contains("TODO.md in the project root"));
        assert!(!text.to_lowercase().contains("mcp"));
        assert!(turn["message"].as_str().unwrap().starts_with("hi\n\nNote: Board and to-do tools work with Claude Code"));

        let Some(f) = agy("open") else { return };
        let refs = Arc::new(Mutex::new(vec![]));
        let r2 = refs.clone();
        let turn = client(&f, target(""), |d| d.on_open_file = Some(Arc::new(move |r| r2.lock().push(r)))).next(input(None, "where is the code of the toolbar of this tab", &[]), &live()).await.unwrap();
        assert!(prompt_arg(&f, 0).contains("[[open:relative/path#L<start>-<end>]]"));
        assert_eq!(turn["message"], "The toolbar is rendered in EditorPane.");
        let refs = refs.lock().clone();
        assert_eq!(refs.len(), 2);
        assert_eq!((refs[0].path.as_str(), refs[0].start_line, refs[0].end_line), ("src/EditorPane.tsx", Some(10), Some(20)));
        assert_eq!((refs[1].path.as_str(), refs[1].start_line), ("../../etc/passwd", None));

        let Some(f) = agy("point") else { return };
        let pts = Arc::new(Mutex::new(vec![]));
        let p2 = pts.clone();
        let turn = client(&f, target(""), |d| d.on_point_at = Some(Arc::new(move |p| p2.lock().push(p)))).next(input(None, "where is the board in orbyte?", &[]), &live()).await.unwrap();
        let text = prompt_arg(&f, 0);
        assert!(text.contains("[[point:<id>]]") && text.contains("board-tab"));
        assert_eq!(turn["message"], "The Board is the tab at the top right.");
        let pts = pts.lock().clone();
        assert_eq!(pts.len(), 1);
        assert_eq!((pts[0].target.as_str(), pts[0].label.as_deref()), ("board-tab", Some("Open boards here")));

        let Some(f) = agy("ok") else { return };
        let turn = client(&f, target(""), |_| {}).next(input(None, "fix the dashboard keyboard handler", &[]), &live()).await.unwrap();
        assert!(!f.args(0).join(" ").contains("TODO.md"));
        assert_eq!(turn["message"], "hi");
    }

    #[test]
    fn step_texts() {
        let m = |v: Value| v.as_object().unwrap().clone();
        assert_eq!(step_text(&m(json!({ "step_type": "tool", "tool_name": "write_file", "tool_info": { "parameters": { "Path": "src/a.ts" } } }))), "write_file: src/a.ts");
        assert_eq!(step_text(&m(json!({ "description": "Reading" }))), "Reading");
        assert_eq!(step_text(&m(json!({}))), "");
    }
}
