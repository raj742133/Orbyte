//! Proof Mode (proof.ts, proof-history.ts): runs the project's own lint/typecheck/test/build npm scripts and records
//! honest evidence. passed = ran and exit 0; failed = ran and non-zero; skipped = no such script; unverified = no
//! reliable result. Finished runs are kept per project in `proof_runs` (newest MAX_PER_PROJECT).
use crate::db::{sql_err, Db};
use crate::stream::{allow_list_env, process_env};
use crate::util::{now_ms, take, take_last};
use once_cell::sync::Lazy;
use orbyte_core::process::{run, which, RunOpts};
use orbyte_core::{redact::REDACTOR, AppError, AppResult, CancellationToken, ErrorCode};
use parking_lot::Mutex;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

pub const MAX_PER_PROJECT: usize = 50;
const EVIDENCE_CHARS: usize = 3500;
static SECRETISH: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)token|secret|password|passwd|credential|api[_-]?key|private[_-]?key").unwrap());
pub const CHECK_IDS: [&str; 4] = ["lint", "typecheck", "test", "build"];

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ProofCheckResult {
    pub id: String,
    pub state: String,
    pub command: String,
    pub exit_code: Option<i64>,
    pub duration_ms: u64,
    pub revision: Option<String>,
    pub evidence: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Counts {
    pub passed: u32,
    pub failed: u32,
    pub skipped: u32,
    pub unverified: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ProofResult {
    pub revision: Option<String>,
    pub dirty: Option<bool>,
    pub started_at: i64,
    pub checks: Vec<ProofCheckResult>,
    pub counts: Counts,
    pub verdict: String,
}
impl ProofResult {
    /// The ProofResult schema's bounds, checked again when a row is read back.
    pub fn valid(&self) -> bool {
        let states = ["passed", "failed", "skipped", "unverified"];
        self.checks.len() <= 4
            && self.revision.as_ref().map(|r| r.len() <= 64).unwrap_or(true)
            && ["passed", "failed", "incomplete"].contains(&self.verdict.as_str())
            && self.checks.iter().all(|c| CHECK_IDS.contains(&c.id.as_str()) && states.contains(&c.state.as_str()) && c.command.chars().count() <= 300 && c.evidence.chars().count() <= 4000 && c.revision.as_ref().map(|r| r.len() <= 64).unwrap_or(true))
    }
}

/// Environment for checks: the allow-list minus anything secret-named.
pub fn clean_env(env: &[(String, String)]) -> Vec<(String, String)> {
    allow_list_env(env, &[]).into_iter().filter(|(k, _)| !SECRETISH.is_match(k)).collect()
}

/// npm.cmd cannot be spawned without a shell on Windows, so npm's own entry script runs under node.
pub fn default_npm() -> Option<(PathBuf, Vec<String>)> {
    if !cfg!(windows) {
        return which("npm").map(|f| (f, vec![]));
    }
    let node = which("node")?;
    let cli = node.parent()?.join("node_modules").join("npm").join("bin").join("npm-cli.js");
    cli.is_file().then(|| (node, vec![cli.to_string_lossy().into_owned()]))
}

async fn revision_of(cwd: &Path) -> (Option<String>, Option<bool>) {
    let Some(git) = which("git") else { return (None, None) };
    let opts = RunOpts { cwd: Some(cwd.to_path_buf()), timeout: Duration::from_secs(10), ..Default::default() };
    let g = git.to_string_lossy().into_owned();
    let Ok(head) = run(&g, ["rev-parse", "HEAD"], &opts, None).await else { return (None, None) };
    if head.code != Some(0) {
        return (None, None);
    }
    let dirty = match run(&g, ["status", "--porcelain"], &opts, None).await {
        Ok(st) if st.code == Some(0) => Some(!st.stdout.trim().is_empty()),
        _ => None,
    };
    (Some(take(head.stdout.trim(), 40)), dirty)
}

pub struct Proof {
    running: Mutex<bool>,
    cancel: Mutex<CancellationToken>,
    pub timeout: Duration,
    /// Tests override how `npm run <script>` is launched.
    pub npm: Option<Arc<dyn Fn() -> Option<(PathBuf, Vec<String>)> + Send + Sync>>,
}

impl Default for Proof {
    fn default() -> Self {
        Self { running: Mutex::new(false), cancel: Mutex::new(CancellationToken::new()), timeout: Duration::from_secs(300), npm: None }
    }
}

struct Running<'a>(&'a Mutex<bool>);
impl Drop for Running<'_> {
    fn drop(&mut self) {
        *self.0.lock() = false;
    }
}

impl Proof {
    pub fn active(&self) -> bool {
        *self.running.lock()
    }
    /// Kills any running check tree (app quit).
    pub fn shutdown(&self) {
        self.cancel.lock().cancel();
    }

    /// One run at a time: overlapping runs would fight over the same build output.
    pub async fn run(&self, root: &Path, checks: &[String]) -> AppResult<ProofResult> {
        {
            let mut r = self.running.lock();
            if *r {
                return Err(AppError::new(ErrorCode::Busy, "Checks are already running."));
            }
            *r = true;
        }
        let _g = Running(&self.running);
        let cancel = CancellationToken::new();
        *self.cancel.lock() = cancel.clone();
        let started_at = now_ms();
        let (revision, dirty) = revision_of(root).await;
        let (scripts, pkg_problem): (serde_json::Map<String, Value>, Option<&str>) = match std::fs::read_to_string(root.join("package.json")) {
            Ok(s) => match serde_json::from_str::<Value>(&s) {
                Ok(v) => (v.get("scripts").and_then(Value::as_object).cloned().unwrap_or_default(), None),
                Err(_) => (Default::default(), Some("package.json could not be read")),
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (Default::default(), None),
            Err(_) => (Default::default(), Some("package.json could not be read")),
        };
        let npm = match &self.npm {
            Some(f) => f(),
            None => default_npm(),
        };
        let mut results: Vec<ProofCheckResult> = vec![];
        let mut seen: Vec<&String> = vec![];
        for id in checks {
            if seen.contains(&id) {
                continue;
            }
            seen.push(id);
            let mk = |state: &str, exit: Option<i64>, ms: u64, evidence: String| ProofCheckResult { id: id.clone(), state: state.into(), command: format!("npm run {id}"), exit_code: exit, duration_ms: ms, revision: revision.clone(), evidence };
            if let Some(p) = pkg_problem {
                results.push(mk("unverified", None, 0, p.into()));
            } else if cancel.is_cancelled() {
                results.push(mk("unverified", None, 0, "Cancelled before it ran (Orbyte was closing).".into()));
            } else if !scripts.get(id).map(Value::is_string).unwrap_or(false) {
                results.push(mk("skipped", None, 0, format!("No \"{id}\" script in package.json; nothing was run.")));
            } else if let Some((file, pre)) = &npm {
                let t0 = now_ms();
                let mut args = pre.clone();
                args.extend(["run".to_string(), id.clone()]);
                let all = process_env();
                let env = clean_env(&all);
                // `run` inherits the parent environment, so everything not kept is removed explicitly.
                let env_remove = all.iter().filter(|(k, _)| !env.iter().any(|(e, _)| e == k)).map(|(k, _)| k.clone()).collect();
                let opts = RunOpts { cwd: Some(root.to_path_buf()), env, env_remove, timeout: self.timeout, ..Default::default() };
                let ms = || (now_ms() - t0).max(0) as u64;
                match run(&file.to_string_lossy(), &args, &opts, Some(&cancel)).await {
                    Ok(r) => {
                        let out = take_last(&REDACTOR.redact(format!("{}\n{}", r.stdout, r.stderr).trim()), EVIDENCE_CHARS);
                        let (state, note) = if cancel.is_cancelled() || r.cancelled {
                            ("unverified", "Cancelled while running (Orbyte was closing); no reliable result.\n")
                        } else if r.timed_out {
                            ("unverified", "Timed out; no reliable result.\n")
                        } else if r.truncated {
                            ("unverified", "Output limit reached; no reliable result.\n")
                        } else if r.code == Some(0) {
                            ("passed", "")
                        } else if r.code.is_none() {
                            ("unverified", "Ended without an exit code.\n")
                        } else {
                            ("failed", "")
                        };
                        results.push(mk(state, r.code.map(i64::from), ms(), take(&format!("{note}{out}"), 4000)));
                    }
                    Err(e) => results.push(mk("unverified", None, ms(), take(&REDACTOR.redact(&format!("Could not start: {e}")), 4000))),
                }
            } else {
                results.push(mk("unverified", None, 0, "npm could not be located; the check was not run.".into()));
            }
        }
        let mut counts = Counts::default();
        for r in &results {
            match r.state.as_str() {
                "passed" => counts.passed += 1,
                "failed" => counts.failed += 1,
                "skipped" => counts.skipped += 1,
                _ => counts.unverified += 1,
            }
        }
        let verdict = if counts.failed > 0 {
            "failed"
        } else if counts.passed as usize == results.len() {
            "passed"
        } else {
            "incomplete"
        };
        Ok(ProofResult { revision, dirty, started_at, checks: results, counts, verdict: verdict.into() })
    }
}

/// proof_runs rows. Never throws: storage problems return false / empty.
pub struct ProofHistory {
    pub db: Option<Arc<Db>>,
}
impl ProofHistory {
    pub fn record(&self, project_id: &str, r: &ProofResult) -> bool {
        let Some(db) = &self.db else { return false };
        if !r.valid() {
            return false;
        }
        let json = serde_json::to_string(r).unwrap_or_default();
        db.try_with(|c| -> rusqlite::Result<()> {
            c.execute("INSERT INTO proof_runs (project_id, started_at, verdict, result_json) VALUES (?, ?, ?, ?)", rusqlite::params![project_id, r.started_at, r.verdict, json])?;
            c.execute(
                "DELETE FROM proof_runs WHERE project_id = ? AND id NOT IN (SELECT id FROM proof_runs WHERE project_id = ? ORDER BY id DESC LIMIT ?)",
                rusqlite::params![project_id, project_id, MAX_PER_PROJECT as i64],
            )?;
            Ok(())
        })
        .map(|r| r.is_ok())
        .unwrap_or(false)
    }

    pub fn list(&self, project_id: &str, limit: Option<usize>) -> Vec<ProofResult> {
        let Some(db) = &self.db else { return vec![] };
        let n = limit.unwrap_or(20).clamp(1, MAX_PER_PROJECT) as i64;
        let rows: Vec<String> = db
            .try_with(|c| -> rusqlite::Result<Vec<String>> {
                let mut st = c.prepare("SELECT result_json FROM proof_runs WHERE project_id = ? ORDER BY id DESC LIMIT ?")?;
                let v = st.query_map(rusqlite::params![project_id, n], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>();
                v
            })
            .and_then(Result::ok)
            .unwrap_or_default();
        rows.iter().filter_map(|r| serde_json::from_str::<ProofResult>(r).ok()).filter(ProofResult::valid).collect()
    }

    pub fn clear(&self, project_id: &str) -> usize {
        let Some(db) = &self.db else { return 0 };
        db.try_with(|c| c.execute("DELETE FROM proof_runs WHERE project_id = ?", [project_id]).map_err(sql_err)).and_then(Result::ok).unwrap_or(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fake_npm(dir: &Path) -> Option<Arc<dyn Fn() -> Option<(PathBuf, Vec<String>)> + Send + Sync>> {
        let node = crate::providers::agent_cli::fake::node()?;
        let script = dir.join("fake-npm.js");
        std::fs::write(&script, "const id = process.argv[3]; console.log('running ' + id + ' token=ghp_abcdefghijklmnopqrstuvwxyz0123456789'); process.exit(id === 'test' ? 1 : 0);").unwrap();
        let s = script.to_string_lossy().into_owned();
        Some(Arc::new(move || Some((node.clone(), vec![s.clone()]))))
    }

    #[tokio::test]
    async fn runs_scripts_with_honest_states() {
        let ws = tempfile::tempdir().unwrap();
        let Some(npm) = fake_npm(ws.path()) else { return };
        std::fs::write(ws.path().join("package.json"), r#"{"scripts":{"lint":"x","test":"y"}}"#).unwrap();
        let p = Proof { npm: Some(npm), ..Default::default() };
        let r = p.run(ws.path(), &["lint".into(), "test".into(), "build".into(), "lint".into()]).await.unwrap();
        assert_eq!(r.checks.iter().map(|c| (c.id.as_str(), c.state.as_str())).collect::<Vec<_>>(), vec![("lint", "passed"), ("test", "failed"), ("build", "skipped")]);
        assert_eq!(r.verdict, "failed");
        assert_eq!(r.counts, Counts { passed: 1, failed: 1, skipped: 1, unverified: 0 });
        assert!(r.checks[0].evidence.contains("running lint"));
        assert!(!r.checks[0].evidence.contains("ghp_abcdefghijklmnopqrstuvwxyz0123456789"));
        assert!(!p.active());

        std::fs::write(ws.path().join("package.json"), "{ broken").unwrap();
        let r = p.run(ws.path(), &["lint".into()]).await.unwrap();
        assert_eq!((r.checks[0].state.as_str(), r.verdict.as_str()), ("unverified", "incomplete"));
        let none = Proof { npm: Some(Arc::new(|| None)), ..Default::default() };
        std::fs::write(ws.path().join("package.json"), r#"{"scripts":{"lint":"x"}}"#).unwrap();
        assert!(none.run(ws.path(), &["lint".into()]).await.unwrap().checks[0].evidence.contains("npm could not be located"));
    }

    #[test]
    fn history_keeps_newest_per_project() {
        let dir = tempfile::tempdir().unwrap();
        crate::db::create_test_db(dir.path());
        let db = Arc::new(Db::new(dir.path().join(crate::db::DB_FILE), false));
        let h = ProofHistory { db: Some(db.clone()) };
        let r = |at: i64| ProofResult { revision: None, dirty: None, started_at: at, checks: vec![], counts: Counts::default(), verdict: "passed".into() };
        for i in 0..55 {
            assert!(h.record("p1", &r(i)));
        }
        h.record("p2", &r(1));
        let l = h.list("p1", None);
        assert_eq!(l.len(), 20);
        assert_eq!(l[0].started_at, 54);
        assert_eq!(h.list("p1", Some(100)).len(), 50);
        db.try_with(|c| c.execute("INSERT INTO proof_runs (project_id, started_at, verdict, result_json) VALUES ('p1', 99, 'passed', '{bad')", []).unwrap());
        assert_eq!(h.list("p1", Some(1)).len(), 0);
        assert_eq!(h.clear("p2"), 1);
        assert!(ProofHistory { db: None }.list("p1", None).is_empty());
        assert!(!clean_env(&[("GITHUB_TOKEN".into(), "x".into()), ("PATH".into(), "p".into())]).iter().any(|(k, _)| k == "GITHUB_TOKEN"));
    }
}
