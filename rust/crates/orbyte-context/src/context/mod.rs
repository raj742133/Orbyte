//! OUC-1 ContextService: sole owner of `.orbyte/context/`. Approval state lives in SQLite, never in the repository.
//! Every write: per-project lock, redaction, size cap, compare-and-swap on the base hash, intent row for crash recovery.
pub mod draft;
pub mod handlers;
pub mod hooks;
pub mod injection;
pub mod projection;

use crate::ws::Workspace;
use crate::{char_len, clip_chars, lf, sha256_hex, sql_err, Db};
use injection::{build_digest, BuildInput, ContextInjection, InjectionFile, DIGEST_BUDGET};
use once_cell::sync::Lazy;
use orbyte_core::{AppError, AppResult, ErrorCode};
use parking_lot::Mutex;
use projection::{plan_agents_block, plan_claude_import, remove_agents_block, BlockPlan, ImportPlan, BLOCK_BEGIN, BLOCK_END, CLAUDE_IMPORT_LINE};
use regex::Regex;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::Arc;

pub const CONTEXT_DIR: &str = ".orbyte/context";
pub const CONTEXT_FILES: [&str; 3] = ["PROJECT.md", "DECISIONS.md", "STATE.md"];
pub const MAX_CONTENT_BYTES: usize = 64 * 1024;
pub const SNAPSHOTS_PER_FILE: i64 = 20;
pub const PROPOSAL_RETENTION_MS: i64 = 90 * 24 * 60 * 60 * 1000;
const MANIFEST: &str = ".orbyte/context/context-manifest.json";

pub fn file_budget(name: &str) -> usize {
    match name {
        "PROJECT.md" => 6000,
        "DECISIONS.md" => 12000,
        _ => 4000,
    }
}

fn rel(name: &str) -> String {
    format!("{CONTEXT_DIR}/{name}")
}

/// Targets whose behaviour was observed live.
pub fn projection_verified() -> BTreeMap<String, Verified> {
    BTreeMap::from([("claude-code".to_string(), Verified { cli_version: "2.1.325".into(), checked_on: "2026-11-17".into() })])
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Verified {
    pub cli_version: String,
    pub checked_on: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectionItem {
    pub target: &'static str,
    pub path: &'static str,
    pub mode: &'static str,
    pub before_sha: Option<String>,
    pub diff: String,
    pub conflict: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ProjectionPlan {
    pub items: Vec<ProjectionItem>,
    pub verified: BTreeMap<String, Verified>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct OutsideChanges {
    pub changed: usize,
    pub since: Option<i64>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileStatus {
    pub name: &'static str,
    pub state: &'static str,
    pub chars: usize,
    pub over_budget: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ContextStatus {
    pub mode: &'static str,
    pub project_id: Option<String>,
    pub message: Option<String>,
    pub files: Vec<FileStatus>,
    pub pending: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_drift: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ContextProposal {
    pub id: String,
    pub file: String,
    pub base_sha: Option<String>,
    pub new_sha: String,
    pub content: String,
    pub diff: String,
    pub source: String,
    pub redacted: bool,
    pub state: String,
    pub created_at: i64,
    pub decided_at: Option<i64>,
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ContextReadResult {
    pub name: String,
    pub content: String,
    pub sha256: Option<String>,
    pub state: &'static str,
    pub approved_content: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub sha256: String,
    pub approved_at: i64,
    pub source: String,
    pub current: bool,
}

/// `ContextManifest` (strict). Hash-free: approval state is never read from the repository.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Manifest {
    pub schema_version: u32,
    pub project_id: String,
    pub files: Vec<String>,
    pub budgets: Budgets,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Budgets {
    #[serde(rename = "PROJECT.md")]
    pub project: i64,
    #[serde(rename = "STATE.md")]
    pub state: i64,
    pub digest: i64,
}

pub(crate) fn is_uuid(s: &str) -> bool {
    s.len() == 36 && uuid::Uuid::parse_str(s).is_ok() && s.as_bytes()[8] == b'-'
}

impl Manifest {
    fn valid(&self) -> bool {
        let b = |n: i64| n > 0 && n <= 20000;
        self.schema_version == 1
            && is_uuid(&self.project_id)
            && !self.files.is_empty()
            && self.files.len() <= 3
            && self.files.iter().all(|f| CONTEXT_FILES.contains(&f.as_str()))
            && b(self.budgets.project)
            && b(self.budgets.state)
            && b(self.budgets.digest)
    }
}

static IMPORT_MARK: Lazy<Regex> = Lazy::new(|| Regex::new(r"<!-- orbyte:imported ([A-Za-z0-9._/-]{1,120}) ([0-9a-f]{16}) -->").unwrap());

/// Instruction files other agent tools keep in a project, in the order they are imported.
pub const IMPORT_FILES: [&str; 6] = ["AGENTS.md", "CLAUDE.md", "GEMINI.md", ".github/copilot-instructions.md", ".cursorrules", ".windsurfrules"];
/// Cursor's rule folder: each `.mdc`/`.md` file in it is a source (at most this many).
const CURSOR_RULES_DIR: &str = ".cursor/rules";
const CURSOR_RULES_MAX: usize = 8;
/// All imported sections together stay within this many characters, shared between the sources found.
const IMPORT_TOTAL_CHARS: usize = 3600;

/// Each source's share of the import budget: 3000 for one, less for several (never under 800).
pub fn import_clip(n: usize) -> usize {
    if n <= 1 {
        3000
    } else {
        (IMPORT_TOTAL_CHARS / n).max(800)
    }
}

/// PROJECT.md with one imported section per source: an existing section for that source is replaced, a new one is
/// appended. Sources whose text is empty after Orbyte's own blocks are removed are skipped.
pub fn with_imports(project: &str, sources: &[(String, String)]) -> String {
    let clip = import_clip(sources.len());
    let mut out = project.to_string();
    for (src, text) in sources {
        if norm_source(text).is_empty() {
            continue;
        }
        let section = import_section_clipped(src, text, clip);
        let found = IMPORT_MARK.captures_iter(&out).find(|c| &c[1] == src.as_str()).map(|c| c.get(0).unwrap().start());
        let range = found.and_then(|m| {
            let start = out[..m].rfind("## Imported from")?;
            let end = m + out[m..].find(IMPORT_END)? + IMPORT_END.len();
            let end = if out[end..].starts_with('\n') { end + 1 } else { end };
            Some((start, end))
        });
        out = match range {
            Some((a, b)) => format!("{}{}{}", &out[..a], section, &out[b..]),
            None => {
                let sep = if out.ends_with("\n\n") || out.is_empty() { "" } else if out.ends_with('\n') { "\n" } else { "\n\n" };
                format!("{out}{sep}{section}")
            }
        };
    }
    out
}
const IMPORT_END: &str = "<!-- orbyte:imported-end -->";

/// Source text without Orbyte's own additions, so only the user's edits count as drift.
pub fn norm_source(text: &str) -> String {
    let mut t = text.replace("\r\n", "\n");
    if let (Some(b), Some(e)) = (t.find(BLOCK_BEGIN), t.find(BLOCK_END)) {
        if e > b {
            t = format!("{}{}", &t[..b], &t[e + BLOCK_END.len()..]);
        }
    }
    t.split('\n').filter(|l| l.trim() != CLAUDE_IMPORT_LINE).collect::<Vec<_>>().join("\n").trim().to_string()
}
fn src_sha(text: &str) -> String {
    sha256_hex(norm_source(text))[..16].to_string()
}
pub fn import_section(src: &str, text: &str) -> String {
    import_section_clipped(src, text, 3000)
}
fn import_section_clipped(src: &str, text: &str, clip: usize) -> String {
    format!("## Imported from {src} (review before approving)\n<!-- orbyte:imported {src} {} -->\n{}\n{IMPORT_END}\n", src_sha(text), clip_chars(&norm_source(text), clip))
}

/// Replaces the imported section of PROJECT.md (marker to end marker) with a fresh one.
pub fn replace_imported(project: &str, src: &str, text: &str) -> Option<String> {
    let m = IMPORT_MARK.find(project)?;
    let end = project.find(IMPORT_END)?;
    if end < m.start() {
        return None;
    }
    let start = project[..m.start()].rfind("## Imported from")?;
    let tail = &project[end + IMPORT_END.len()..];
    let tail = tail.strip_prefix('\n').unwrap_or(tail);
    Some(format!("{}{}{}", &project[..start], import_section(src, text), tail))
}

/// Line diff (LCS) of two texts, for review.
pub fn line_diff(before: &str, after: &str) -> String {
    let (bl, al) = (lf(before), lf(after));
    let a: Vec<&str> = bl.split('\n').collect();
    let b: Vec<&str> = al.split('\n').collect();
    let (n, m) = (a.len(), b.len());
    if n * m > 4_000_000 {
        return format!("(diff too large to show: {n} lines before, {m} after)");
    }
    let w = m + 1;
    let mut t = vec![0u32; (n + 1) * w];
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            t[i * w + j] = if a[i] == b[j] { t[(i + 1) * w + j + 1] + 1 } else { t[(i + 1) * w + j].max(t[i * w + j + 1]) };
        }
    }
    let mut out = vec![];
    let (mut i, mut j) = (0, 0);
    while i < n && j < m {
        if a[i] == b[j] {
            out.push(format!("  {}", a[i]));
            i += 1;
            j += 1;
        } else if t[(i + 1) * w + j] >= t[i * w + j + 1] {
            out.push(format!("- {}", a[i]));
            i += 1;
        } else {
            out.push(format!("+ {}", b[j]));
            j += 1;
        }
    }
    out.extend(a[i..].iter().map(|x| format!("- {x}")));
    out.extend(b[j..].iter().map(|x| format!("+ {x}")));
    out.join("\n")
}

static DECISION_HEAD: Lazy<Regex> = Lazy::new(|| Regex::new(r"^### D-(\d+)\s*·\s*([^·\n]*?)\s*·\s*(\w+)\s*$").unwrap());
static DECISION_STATUS: Lazy<Regex> = Lazy::new(|| Regex::new(r"\s*·\s*\w+\s*$").unwrap());

fn decision_entries(text: &str) -> Vec<(String, String)> {
    let norm = lf(text);
    let mut out: Vec<(String, String)> = vec![];
    for p in injection::split_decisions(&norm) {
        let first = p.split('\n').next().unwrap_or("");
        if let Some(m) = DECISION_HEAD.captures(first) {
            let head = DECISION_STATUS.replace(first, "").to_string();
            let body = format!("{head}{}", &p[first.len()..]).trim().to_string();
            let id = m[1].to_string();
            if let Some(e) = out.iter_mut().find(|e| e.0 == id) {
                e.1 = body;
            } else {
                out.push((id, body));
            }
        }
    }
    out
}

/// Approved decision text is immutable: an edit may add entries and flip an entry's status, nothing else.
pub fn validate_decisions_edit(base: &str, next: &str) -> Option<String> {
    let after: HashMap<String, String> = decision_entries(next).into_iter().collect();
    for (id, body) in decision_entries(base) {
        match after.get(&id) {
            None => return Some(format!("Decision D-{id} cannot be removed; mark it superseded instead.")),
            Some(b) if *b != body => return Some(format!("Decision D-{id} cannot be edited; add a new decision that supersedes it.")),
            _ => {}
        }
    }
    None
}

/// Next free decision number, zero-padded to four digits.
pub fn next_decision_id(text: &str) -> String {
    let max = decision_entries(text).iter().map(|(id, _)| id.parse::<u64>().unwrap_or(0)).max().unwrap_or(0);
    format!("D-{:04}", max + 1)
}

const OBSERVED_OPEN: &str = "<!-- orbyte:observed -->";
const OBSERVED_CLOSE: &str = "<!-- /orbyte:observed -->";
const OBSERVED_LINE_MAX: usize = 200;
const OBSERVED_KEEP: usize = 6;

fn observed_span(x: &str) -> Option<(usize, usize)> {
    let a = x.find(OBSERVED_OPEN)?;
    let b = x[a..].find(OBSERVED_CLOSE)? + a;
    (b > a).then_some((a, b))
}

/// A model draft replaces STATE.md whole, so keep Orbyte's own block: drop any block the draft carries and re-append
/// the one on disk.
pub fn carry_observed(draft: &str, current: &str) -> String {
    let base = match observed_span(draft) {
        Some((a, b)) => format!("{}{}", &draft[..a], &draft[b + OBSERVED_CLOSE.len()..]).trim_end().to_string() + "\n",
        None => draft.to_string(),
    };
    match observed_span(current) {
        None => base,
        Some((a, b)) => format!("{}\n\n{}\n", base.trim_end(), &current[a..b + OBSERVED_CLOSE.len()]),
    }
}

/// Puts new observed lines at the top of the Orbyte-owned block in STATE.md (newest first, bounded).
pub fn with_observed(state: &str, lines: &[String]) -> String {
    let span = observed_span(state);
    let old: Vec<String> = span
        .map(|(a, b)| state[a + OBSERVED_OPEN.len()..b].split('\n').map(|l| l.trim().to_string()).filter(|l| l.starts_with("- ")).collect())
        .unwrap_or_default();
    let merged: Vec<String> = lines.iter().cloned().chain(old.into_iter().filter(|l| !lines.contains(l))).take(OBSERVED_KEEP).collect();
    let block = format!("{OBSERVED_OPEN}\n## Observed by Orbyte (automatic, newest first)\n{}\n{OBSERVED_CLOSE}", merged.join("\n"));
    match span {
        Some((a, b)) => format!("{}{}{}", &state[..a], block, &state[b + OBSERVED_CLOSE.len()..]),
        None => format!("{}\n\n{block}\n", state.trim_end()),
    }
}

fn template(name: &str) -> &'static str {
    match name {
        "PROJECT.md" => "# Project\n\n## Constraints\n- (Rules every tool must follow in this project. Keep this short.)\n\n## Overview\n(What this project is and how it is laid out.)\n",
        "DECISIONS.md" => "# Decisions\n\n(Append-only. Add entries like: ### D-0001 · 2026-01-01 · active)\n",
        _ => "# State\n\n- Current work:\n- Open questions:\n- Risks:\n",
    }
}

type Disk = Option<(String, String)>; // (content, sha)

enum Loaded {
    None,
    Invalid(String),
    Ok(Manifest),
}

pub struct ProposeReq<'a> {
    pub file: &'a str,
    pub content: &'a str,
    pub base_sha: Option<&'a str>,
    pub source: &'a str,
    pub task_id: Option<&'a str>,
}

fn static_name(file: &str) -> &'static str {
    CONTEXT_FILES.iter().find(|f| **f == file).copied().unwrap_or("STATE.md")
}

pub struct ContextService {
    db: Db,
    now: Box<dyn Fn() -> i64 + Send + Sync>,
    locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    /// Where `remove` moves `.orbyte/context` (recoverable), instead of the OS trash.
    trash_dir: PathBuf,
    /// Try the Recycle Bin first (the app; tests keep to `trash_dir` so they never touch the real one).
    os_trash: bool,
}

impl ContextService {
    /// Deletes go to the Recycle Bin when possible, else to `trash_dir`.
    pub fn with_os_trash(mut self) -> Self {
        self.os_trash = true;
        self
    }

    pub fn new(db: Db, trash_dir: PathBuf, now: Option<Box<dyn Fn() -> i64 + Send + Sync>>) -> Self {
        Self { db, now: now.unwrap_or_else(|| Box::new(crate::now_ms)), locks: Mutex::new(HashMap::new()), trash_dir, os_trash: false }
    }

    fn now(&self) -> i64 {
        (self.now)()
    }

    /// One writer per project at a time.
    fn locked<T>(&self, ws: &Workspace, f: impl FnOnce() -> AppResult<T>) -> AppResult<T> {
        let key = ws.root.to_string_lossy().to_lowercase();
        let l = self.locks.lock().entry(key).or_insert_with(|| Arc::new(Mutex::new(()))).clone();
        let _g = l.lock();
        f()
    }

    /// Reads refuse links anywhere on `.orbyte/context/<file>`. `Ok(false)` = something on the path is missing.
    fn assert_no_links(ws: &Workspace, parts: &[&str]) -> AppResult<bool> {
        let mut p = ws.root.clone();
        for part in parts {
            p = p.join(part);
            match std::fs::symlink_metadata(&p) {
                Err(_) => return Ok(false),
                Ok(st) if st.file_type().is_symlink() || is_reparse(&st) => return Err(AppError::path_rejected("Project memory cannot be read through a link")),
                Ok(_) => {}
            }
        }
        Ok(true)
    }

    fn read_disk(ws: &Workspace, path: &str) -> AppResult<Disk> {
        let parts: Vec<&str> = path.split('/').collect();
        if !Self::assert_no_links(ws, &parts)? {
            return Ok(None);
        }
        match ws.read(path) {
            Ok(f) => Ok(Some((f.content, f.hash))),
            Err(e) if e.code == ErrorCode::NotFound => Ok(None),
            Err(e) => Err(e),
        }
    }

    fn load_manifest(ws: &Workspace) -> Loaded {
        let d = match Self::read_disk(ws, MANIFEST) {
            Ok(d) => d,
            Err(e) => return Loaded::Invalid(e.message),
        };
        let Some((content, _)) = d else { return Loaded::None };
        match serde_json::from_str::<serde_json::Value>(&content) {
            Err(_) => Loaded::Invalid("The project memory manifest is not valid JSON. Project memory is off until it is fixed or deleted.".into()),
            Ok(v) => match serde_json::from_value::<Manifest>(v) {
                Ok(m) if m.valid() => Loaded::Ok(m),
                _ => Loaded::Invalid("The project memory manifest is not valid. Project memory is off until it is fixed or deleted.".into()),
            },
        }
    }

    fn enabled(&self, pid: &str) -> AppResult<Option<bool>> {
        self.db.lock().query_row("SELECT enabled FROM context_projects WHERE project_id = ?", [pid], |r| r.get::<_, i64>(0)).optional().map(|o| o.map(|e| e == 1)).map_err(sql_err)
    }

    fn ensure_project(&self, pid: &str, ws: &Workspace) -> AppResult<()> {
        let key = sha256_hex(ws.root.to_string_lossy().to_lowercase())[..16].to_string();
        let exists = self.enabled(pid)?.is_some();
        let c = self.db.lock();
        if exists {
            c.execute("UPDATE context_projects SET root_key = ? WHERE project_id = ?", params![key, pid]).map_err(sql_err)?;
        } else {
            c.execute("INSERT INTO context_projects (project_id, root_key, enabled, created_at) VALUES (?, ?, 1, ?)", params![pid, key, self.now()]).map_err(sql_err)?;
        }
        Ok(())
    }

    fn is_approved(&self, pid: &str, file: &str, sha: &str) -> bool {
        self.db.lock().query_row("SELECT 1 FROM context_approved WHERE project_id = ? AND file = ? AND sha256 = ?", params![pid, file, sha], |_| Ok(())).optional().ok().flatten().is_some()
    }

    fn last_snapshot(&self, pid: &str, file: &str) -> Option<(String, String)> {
        self.db
            .lock()
            .query_row("SELECT sha256, content FROM context_snapshots WHERE project_id = ? AND file = ? ORDER BY approved_at DESC, rowid DESC LIMIT 1", params![pid, file], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()
            .ok()
            .flatten()
    }

    fn record_approved(&self, pid: &str, file: &str, hash: &str, content: &str, source: &str, task_id: Option<&str>) -> AppResult<()> {
        let t = self.now();
        let c = self.db.lock();
        c.execute("INSERT OR IGNORE INTO context_approved (project_id, file, sha256, approved_at, source, task_id) VALUES (?, ?, ?, ?, ?, ?)", params![pid, file, hash, t, source, task_id]).map_err(sql_err)?;
        c.execute("INSERT OR REPLACE INTO context_snapshots (project_id, file, sha256, content, approved_at, source) VALUES (?, ?, ?, ?, ?, ?)", params![pid, file, hash, content, t, source]).map_err(sql_err)?;
        c.execute(
            "DELETE FROM context_snapshots WHERE project_id = ? AND file = ? AND rowid NOT IN
             (SELECT rowid FROM context_snapshots WHERE project_id = ? AND file = ? ORDER BY approved_at DESC, rowid DESC LIMIT ?)",
            params![pid, file, pid, file, SNAPSHOTS_PER_FILE],
        )
        .map_err(sql_err)?;
        Ok(())
    }

    /// Finishes or discards writes that a crash interrupted.
    fn recover(&self, ws: &Workspace, pid: &str) -> AppResult<()> {
        let intents: Vec<(String, String, String)> = {
            let c = self.db.lock();
            let mut st = c.prepare("SELECT proposal_id, file, new_sha FROM context_write_intents WHERE project_id = ?").map_err(sql_err)?;
            let rows = st.query_map([pid], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).map_err(sql_err)?;
            rows.filter_map(Result::ok).collect()
        };
        for (proposal_id, file, new_sha) in intents {
            let prop: Option<(String, String, Option<String>)> = self
                .db
                .lock()
                .query_row("SELECT content, source, task_id FROM context_proposals WHERE id = ?", [&proposal_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                .optional()
                .map_err(sql_err)?;
            let mut adopted = false;
            if let Ok(Some((content, sha))) = Self::read_disk(ws, &rel(&file)) {
                if let Some((pc, ps, pt)) = &prop {
                    if sha256_hex(lf(&content)) == new_sha {
                        self.record_approved(pid, &file, &sha, pc, ps, pt.as_deref())?;
                        self.db.lock().execute("UPDATE context_proposals SET state = 'applied', decided_at = ?, note = 'Finished after an interrupted write' WHERE id = ?", params![self.now(), proposal_id]).map_err(sql_err)?;
                        adopted = true;
                    }
                }
            }
            let c = self.db.lock();
            if !adopted {
                c.execute("UPDATE context_proposals SET state = 'failed', decided_at = ?, note = 'Write was interrupted; the file was not changed by Orbyte' WHERE id = ? AND state = 'approved'", params![self.now(), proposal_id]).map_err(sql_err)?;
            }
            c.execute("DELETE FROM context_write_intents WHERE proposal_id = ?", [&proposal_id]).map_err(sql_err)?;
        }
        Ok(())
    }

    fn prune(&self, pid: &str) -> AppResult<()> {
        self.db
            .lock()
            .execute("DELETE FROM context_proposals WHERE project_id = ? AND state IN ('applied','rejected','expired','failed') AND decided_at IS NOT NULL AND decided_at < ?", params![pid, self.now() - PROPOSAL_RETENTION_MS])
            .map_err(sql_err)?;
        Ok(())
    }

    fn validate_content(raw: &str) -> AppResult<(String, bool)> {
        if raw.contains('\0') {
            return Err(AppError::new(ErrorCode::Binary, "Project memory must be plain UTF-8 text"));
        }
        let red = lf(&orbyte_core::redact::redact(raw));
        if red.len() > MAX_CONTENT_BYTES {
            return Err(AppError::new(ErrorCode::TooLarge, format!("Project memory files are limited to {} KB", MAX_CONTENT_BYTES / 1024)));
        }
        let redacted = red != lf(raw);
        Ok((red, redacted))
    }

    fn ready(&self, ws: &Workspace) -> AppResult<Manifest> {
        match Self::load_manifest(ws) {
            Loaded::None => Err(AppError::not_found("Project memory is not set up for this folder")),
            Loaded::Invalid(m) => Err(AppError::validation(m)),
            Loaded::Ok(m) => {
                self.ensure_project(&m.project_id, ws)?;
                if self.enabled(&m.project_id)? != Some(true) {
                    return Err(AppError::validation("Project memory is switched off for this folder"));
                }
                Ok(m)
            }
        }
    }

    fn get(&self, id: &str, pid: &str) -> AppResult<ContextProposal> {
        self.db
            .lock()
            .query_row("SELECT id, file, base_sha, new_sha, content, diff, source, redacted, state, created_at, decided_at, note FROM context_proposals WHERE id = ? AND project_id = ?", params![id, pid], row_to_proposal)
            .optional()
            .map_err(sql_err)?
            .ok_or_else(|| AppError::not_found("Proposal not found"))
    }

    fn set_state(&self, id: &str, state: &str, note: Option<&str>) -> AppResult<()> {
        self.db.lock().execute("UPDATE context_proposals SET state = ?, note = ?, decided_at = ? WHERE id = ?", params![state, note, self.now(), id]).map_err(sql_err)?;
        Ok(())
    }

    fn propose_locked(&self, ws: &Workspace, pid: &str, req: ProposeReq) -> AppResult<ContextProposal> {
        let (content, redacted) = Self::validate_content(req.content)?;
        let disk = Self::read_disk(ws, &rel(req.file))?;
        if disk.as_ref().map(|d| d.1.as_str()) != req.base_sha {
            return Err(AppError::new(ErrorCode::Conflict, "The file changed since it was opened. Reload it before proposing a change."));
        }
        if req.file == "DECISIONS.md" {
            if let Some((dc, _)) = &disk {
                if let Some(bad) = validate_decisions_edit(dc, &content) {
                    return Err(AppError::validation(bad));
                }
            }
        }
        if disk.as_ref().is_some_and(|d| lf(&d.0) == content) {
            return Err(AppError::validation("No change to propose"));
        }
        let new_sha = sha256_hex(&content);
        let id = sha256_hex(format!("{pid}|{}|{}|{new_sha}", req.file, req.base_sha.unwrap_or("")))[..32].to_string();
        if let Ok(existing) = self.get(&id, pid) {
            if existing.state == "pending" {
                return Ok(existing);
            }
        }
        self.prune(pid)?;
        let diff = line_diff(disk.as_ref().map(|d| d.0.as_str()).unwrap_or(""), &content);
        self.db
            .lock()
            .execute(
                "INSERT OR REPLACE INTO context_proposals (id, project_id, file, base_sha, new_sha, content, diff, source, task_id, redacted, state, note, created_at, decided_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, NULL)",
                params![id, pid, req.file, req.base_sha, new_sha, content, diff, req.source, req.task_id, redacted as i64, self.now()],
            )
            .map_err(sql_err)?;
        self.get(&id, pid)
    }

    fn ensure_dirs(ws: &Workspace) -> AppResult<()> {
        for dir in [".orbyte", CONTEXT_DIR, ".orbyte/context/local"] {
            match std::fs::symlink_metadata(ws.root.join(dir)) {
                Ok(st) if st.file_type().is_symlink() || is_reparse(&st) => return Err(AppError::path_rejected("Project memory folders cannot be links")),
                Ok(_) => {}
                Err(_) => ws.mkdir(dir)?,
            }
        }
        Ok(())
    }

    fn decide_locked(&self, ws: &Workspace, pid: &str, proposal_id: &str, approve: bool, edited: Option<&str>) -> AppResult<ContextProposal> {
        let row = self.get(proposal_id, pid)?;
        if row.state != "pending" {
            return Err(AppError::new(ErrorCode::Conflict, format!("This proposal is already {}", row.state)));
        }
        if !approve {
            self.set_state(&row.id, "rejected", None)?;
            return self.get(&row.id, pid);
        }
        let (task_id,): (Option<String>,) = self.db.lock().query_row("SELECT task_id FROM context_proposals WHERE id = ?", [&row.id], |r| Ok((r.get(0)?,))).map_err(sql_err)?;
        let file = row.file.clone();
        let mut content = row.content.clone();
        let mut redacted = row.redacted;
        if let Some(e) = edited {
            let (c, r) = Self::validate_content(e)?;
            content = c;
            redacted = redacted || r;
        }
        let disk = Self::read_disk(ws, &rel(&file))?;
        if disk.as_ref().map(|d| d.1.clone()) != row.base_sha {
            self.set_state(&row.id, "expired", Some("The file changed after this proposal was made"))?;
            return self.get(&row.id, pid);
        }
        if file == "DECISIONS.md" {
            if let Some((dc, _)) = &disk {
                if let Some(bad) = validate_decisions_edit(dc, &content) {
                    return Err(AppError::validation(bad));
                }
            }
        }
        let new_sha = sha256_hex(&content);
        let diff = if edited.is_some() { line_diff(disk.as_ref().map(|d| d.0.as_str()).unwrap_or(""), &content) } else { row.diff.clone() };
        {
            let c = self.db.lock();
            c.execute("UPDATE context_proposals SET state = 'approved', content = ?, new_sha = ?, diff = ?, redacted = ? WHERE id = ?", params![content, new_sha, diff, redacted as i64, row.id]).map_err(sql_err)?;
            c.execute("INSERT OR REPLACE INTO context_write_intents (proposal_id, project_id, file, new_sha, created_at) VALUES (?, ?, ?, ?, ?)", params![row.id, pid, file, new_sha, self.now()]).map_err(sql_err)?;
        }
        match ws.write(&rel(&file), &content, row.base_sha.as_deref()) {
            Ok(hash) => {
                self.record_approved(pid, &file, &hash, &content, &row.source, task_id.as_deref())?;
                let c = self.db.lock();
                c.execute("UPDATE context_proposals SET state = 'applied', decided_at = ? WHERE id = ?", params![self.now(), row.id]).map_err(sql_err)?;
                c.execute("UPDATE context_proposals SET state = 'expired', note = 'The file changed after this proposal was made', decided_at = ? WHERE project_id = ? AND file = ? AND state = 'pending'", params![self.now(), pid, file]).map_err(sql_err)?;
            }
            Err(e) => {
                if e.code == ErrorCode::Conflict {
                    self.set_state(&row.id, "expired", Some("The file changed while saving"))?;
                } else {
                    self.set_state(&row.id, "failed", Some(&clip_chars(&e.message, 200)))?;
                }
                self.db.lock().execute("DELETE FROM context_write_intents WHERE proposal_id = ?", [&row.id]).map_err(sql_err)?;
                return self.get(&row.id, pid);
            }
        }
        self.db.lock().execute("DELETE FROM context_write_intents WHERE proposal_id = ?", [&row.id]).map_err(sql_err)?;
        self.get(&row.id, pid)
    }

    fn projection_body_sha(&self, pid: &str, target: &str) -> Option<String> {
        self.db.lock().query_row("SELECT body_sha FROM context_projection WHERE project_id = ? AND target = ?", params![pid, target], |r| r.get(0)).optional().ok().flatten()
    }

    /// `(text, body_sha, conflict, mode, before)`.
    fn projected_text(&self, ws: &Workspace, pid: &str, target: &str) -> AppResult<(Option<String>, Option<String>, Option<String>, &'static str, String)> {
        if target == "claude" {
            let d = Self::read_disk(ws, "CLAUDE.md")?;
            let before = d.as_ref().map(|x| x.0.clone()).unwrap_or_default();
            return Ok(match plan_claude_import(d.as_ref().map(|x| x.0.as_str())) {
                ImportPlan::Ok { mode, after } => (after, None, None, mode, before),
                ImportPlan::Conflict(c) => (None, None, Some(c), "none", before),
            });
        }
        let d = Self::read_disk(ws, "AGENTS.md")?;
        let before = d.as_ref().map(|x| x.0.clone()).unwrap_or_default();
        let inj = self.build_injection(ws, None, None);
        let last = self.projection_body_sha(pid, "agents");
        Ok(match plan_agents_block(d.as_ref().map(|x| x.0.as_str()), &inj.text, last.as_deref()) {
            BlockPlan::Ok { mode, after, body_sha } => (Some(after), Some(body_sha), None, mode, before),
            BlockPlan::Conflict(c) => (None, None, Some(c), "none", before),
        })
    }

    fn plan_projection(&self, ws: &Workspace, pid: &str) -> AppResult<ProjectionPlan> {
        let mut items = vec![];
        for (target, path) in [("agents", "AGENTS.md"), ("claude", "CLAUDE.md")] {
            let d = Self::read_disk(ws, path)?;
            if target == "claude" && d.is_none() {
                continue; // never create CLAUDE.md
            }
            let (text, _, conflict, mode, before) = self.projected_text(ws, pid, target)?;
            items.push(ProjectionItem { target, path, mode, before_sha: d.map(|x| x.1), diff: text.map(|t| line_diff(&before, &t)).unwrap_or_default(), conflict });
        }
        Ok(ProjectionPlan { items, verified: projection_verified() })
    }

    // ---- public API ----

    pub fn status(&self, ws: &Workspace) -> AppResult<ContextStatus> {
        let none = |mode, message| ContextStatus { mode, project_id: None, message, files: vec![], pending: 0, source_drift: None };
        let m = match Self::load_manifest(ws) {
            Loaded::None => return Ok(none("none", None)),
            Loaded::Invalid(msg) => return Ok(none("invalid", Some(msg))),
            Loaded::Ok(m) => m,
        };
        let pid = m.project_id;
        self.ensure_project(&pid, ws)?;
        if self.enabled(&pid)? != Some(true) {
            return Ok(ContextStatus { mode: "disabled", project_id: Some(pid), message: Some("Project memory is switched off for this folder.".into()), files: vec![], pending: 0, source_drift: None });
        }
        self.recover(ws, &pid)?;
        let mut files = vec![];
        for name in CONTEXT_FILES {
            match Self::read_disk(ws, &rel(name)) {
                Err(_) => files.push(FileStatus { name, state: "changed-outside", chars: 0, over_budget: false }),
                Ok(None) => files.push(FileStatus { name, state: "missing", chars: 0, over_budget: false }),
                Ok(Some((c, sha))) => {
                    let n = char_len(&c);
                    files.push(FileStatus { name, state: if self.is_approved(&pid, name, &sha) { "approved" } else { "changed-outside" }, chars: n, over_budget: n > file_budget(name) })
                }
            }
        }
        let pending: i64 = self.db.lock().query_row("SELECT COUNT(*) FROM context_proposals WHERE project_id = ? AND state = 'pending'", [&pid], |r| r.get(0)).map_err(sql_err)?;
        let mut drift = vec![];
        if let Ok(Some((proj, _))) = Self::read_disk(ws, &rel("PROJECT.md")) {
            for mk in IMPORT_MARK.captures_iter(&proj) {
                if let Ok(Some((cur, _))) = Self::read_disk(ws, &mk[1]) {
                    if src_sha(&cur) != mk[2] && !drift.contains(&mk[1].to_string()) {
                        drift.push(mk[1].to_string());
                    }
                }
            }
        }
        Ok(ContextStatus { mode: "on", project_id: Some(pid), message: None, files, pending, source_drift: Some(drift) })
    }

    pub fn read(&self, ws: &Workspace, file: &str) -> AppResult<ContextReadResult> {
        let m = self.ready(ws)?;
        let name = file.to_string();
        let Some((content, sha)) = Self::read_disk(ws, &rel(file))? else {
            return Ok(ContextReadResult { name, content: String::new(), sha256: None, state: "missing", approved_content: None });
        };
        if self.is_approved(&m.project_id, file, &sha) {
            return Ok(ContextReadResult { name, approved_content: Some(content.clone()), content, sha256: Some(sha), state: "approved" });
        }
        let approved = self.last_snapshot(&m.project_id, file).map(|s| s.1);
        Ok(ContextReadResult { name, content, sha256: Some(sha), state: "changed-outside", approved_content: approved })
    }

    pub fn init(&self, ws: &Workspace, seed_from_existing: bool, refresh_from_existing: bool) -> AppResult<(String, Vec<ContextProposal>)> {
        self.locked(ws, || {
            let m = Self::load_manifest(ws);
            if let Loaded::Invalid(msg) = &m {
                return Err(AppError::validation(msg.clone()));
            }
            Self::ensure_dirs(ws)?;
            let pid = match m {
                Loaded::Ok(m) => m.project_id,
                _ => {
                    let pid = uuid::Uuid::new_v4().to_string();
                    let manifest = Manifest {
                        schema_version: 1,
                        project_id: pid.clone(),
                        files: CONTEXT_FILES.iter().map(|s| s.to_string()).collect(),
                        budgets: Budgets { project: file_budget("PROJECT.md") as i64, state: file_budget("STATE.md") as i64, digest: DIGEST_BUDGET as i64 },
                    };
                    ws.write(MANIFEST, &format!("{}\n", serde_json::to_string_pretty(&manifest).map_err(AppError::internal)?), None)?;
                    pid
                }
            };
            if Self::read_disk(ws, ".orbyte/context/local/.gitignore")?.is_none() {
                ws.write(".orbyte/context/local/.gitignore", "*\n", None)?;
            }
            self.ensure_project(&pid, ws)?;
            self.db.lock().execute("UPDATE context_projects SET enabled = 1 WHERE project_id = ?", [&pid]).map_err(sql_err)?;
            self.recover(ws, &pid)?;
            let mut out = vec![];
            if refresh_from_existing {
                if let Some((proj, psha)) = Self::read_disk(ws, &rel("PROJECT.md"))? {
                    let mut srcs: Vec<(String, String)> = vec![];
                    for src in IMPORT_MARK.captures_iter(&proj).map(|c| c[1].to_string()) {
                        if let Some((cur, _)) = Self::read_disk(ws, &src)? {
                            if !srcs.iter().any(|(s, _)| *s == src) {
                                srcs.push((src, cur));
                            }
                        }
                    }
                    let next = with_imports(&proj, &srcs);
                    if !srcs.is_empty() && next != proj {
                        out.push(self.propose_locked(ws, &pid, ProposeReq { file: "PROJECT.md", content: &next, base_sha: Some(&psha), source: "external", task_id: None })?);
                    }
                }
                return Ok((pid, out));
            }
            for name in CONTEXT_FILES {
                if Self::read_disk(ws, &rel(name))?.is_some() {
                    continue;
                }
                let mut text = template(name).to_string();
                if name == "PROJECT.md" && seed_from_existing {
                    let srcs = Self::import_sources(ws);
                    if !srcs.is_empty() {
                        text = with_imports(&text, &srcs);
                    }
                }
                out.push(self.propose_locked(ws, &pid, ProposeReq { file: name, content: &text, base_sha: None, source: "setup", task_id: None })?);
            }
            Ok((pid, out))
        })
    }

    /// The other tools' instruction files present in this project: (repo-relative path, text).
    pub fn import_sources(ws: &Workspace) -> Vec<(String, String)> {
        let mut out: Vec<(String, String)> = vec![];
        for f in IMPORT_FILES {
            if let Ok(c) = ws.read(f) {
                out.push((f.to_string(), c.content));
            }
        }
        if let Ok(rd) = std::fs::read_dir(ws.root.join(CURSOR_RULES_DIR)) {
            let mut names: Vec<String> = rd
                .filter_map(Result::ok)
                .filter(|e| e.file_type().map(|t| t.is_file()).unwrap_or(false))
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .filter(|n| (n.ends_with(".mdc") || n.ends_with(".md")) && n.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c)))
                .collect();
            names.sort();
            for n in names.into_iter().take(CURSOR_RULES_MAX) {
                let rel = format!("{CURSOR_RULES_DIR}/{n}");
                if let Ok(c) = ws.read(&rel) {
                    out.push((rel, c.content));
                }
            }
        }
        out
    }

    /// One proposal that brings every other tool's instruction file into PROJECT.md (each in its own marked section,
    /// replaced on a later import). None when there is nothing new. The user reviews it before it counts.
    pub fn import_others(&self, ws: &Workspace) -> AppResult<(Option<ContextProposal>, Vec<String>)> {
        let srcs = Self::import_sources(ws);
        let names: Vec<String> = srcs.iter().filter(|(_, t)| !norm_source(t).is_empty()).map(|(n, _)| n.clone()).collect();
        if names.is_empty() {
            return Ok((None, names));
        }
        self.locked(ws, || {
            let pid = self.ready(ws)?.project_id;
            let (proj, psha) = Self::read_disk(ws, &rel("PROJECT.md"))?.ok_or_else(|| AppError::validation("Set up project memory first."))?;
            let next = with_imports(&proj, &srcs);
            if next == proj {
                return Ok((None, names.clone()));
            }
            let p = self.propose_locked(ws, &pid, ProposeReq { file: "PROJECT.md", content: &next, base_sha: Some(&psha), source: "external", task_id: None })?;
            Ok((Some(p), names.clone()))
        })
    }

    pub fn propose(&self, ws: &Workspace, req: ProposeReq) -> AppResult<ContextProposal> {
        self.locked(ws, || {
            let m = self.ready(ws)?;
            self.propose_locked(ws, &m.project_id, req)
        })
    }

    pub fn decide(&self, ws: &Workspace, proposal_id: &str, approve: bool, edited: Option<&str>) -> AppResult<ContextProposal> {
        self.locked(ws, || {
            let m = self.ready(ws)?;
            self.decide_locked(ws, &m.project_id, proposal_id, approve, edited)
        })
    }

    /// Records facts Orbyte itself observed in a bounded block of STATE.md. Best effort; never errors.
    pub fn observe(&self, ws: &Workspace, facts: &[String], task_id: Option<&str>) -> bool {
        static WS_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"\s+").unwrap());
        self.locked(ws, || {
            let clean: Vec<String> = facts.iter().map(|f| clip_chars(WS_RE.replace_all(f, " ").trim(), OBSERVED_LINE_MAX)).filter(|f| !f.is_empty()).collect();
            if clean.is_empty() {
                return Ok(false);
            }
            let Ok(m) = self.ready(ws) else { return Ok(false) };
            let pid = m.project_id;
            let Some((content, sha)) = Self::read_disk(ws, &rel("STATE.md")).ok().flatten() else { return Ok(false) };
            if !self.is_approved(&pid, "STATE.md", &sha) {
                return Ok(false);
            }
            let cur = lf(&content);
            let next = with_observed(&cur, &clean.iter().map(|f| format!("- {f}")).collect::<Vec<_>>());
            if next == cur {
                return Ok(false);
            }
            let p = match self.propose_locked(ws, &pid, ProposeReq { file: "STATE.md", content: &next, base_sha: Some(&sha), source: "observed", task_id }) {
                Ok(p) => p,
                Err(_) => return Ok(false),
            };
            Ok(self.decide_locked(ws, &pid, &p.id, true, None).map(|p| p.state == "applied").unwrap_or(false))
        })
        .unwrap_or(false)
    }

    /// Latest derived handoff for CLIs started outside Orbyte. Local, git-ignored, never injected.
    pub fn handoff_write(&self, ws: &Workspace, text: &str) -> AppResult<()> {
        self.locked(ws, || {
            self.ready(ws)?;
            let path = rel("local/HANDOFF.md");
            if Self::read_disk(ws, &rel("local/.gitignore"))?.is_none() {
                ws.write(&rel("local/.gitignore"), "*\n", None)?;
            }
            let cur = Self::read_disk(ws, &path)?;
            ws.write(&path, &format!("{}\n", orbyte_core::redact::redact(text).trim()), cur.as_ref().map(|c| c.1.as_str()))?;
            Ok(())
        })
    }

    pub fn inbox_ingest(&self, ws: &Workspace) -> AppResult<Option<ContextProposal>> {
        self.locked(ws, || {
            let pid = self.ready(ws)?.project_id;
            let Some((inbox, isha)) = Self::read_disk(ws, &rel("local/INBOX.md"))? else { return Ok(None) };
            if inbox.trim().is_empty() {
                return Ok(None);
            }
            if self.projection_body_sha(&pid, "inbox").as_deref() == Some(isha.as_str()) {
                return Ok(None);
            }
            let state = Self::read_disk(ws, &rel("STATE.md"))?;
            let content = draft::with_inbox(state.as_ref().map(|s| s.0.as_str()).unwrap_or(""), &inbox);
            let prop = self.propose_locked(ws, &pid, ProposeReq { file: "STATE.md", content: &content, base_sha: state.as_ref().map(|s| s.1.as_str()), source: "external", task_id: None })?;
            self.db.lock().execute("INSERT OR REPLACE INTO context_projection (project_id, target, body_sha, written_at) VALUES (?, 'inbox', ?, ?)", params![pid, isha, self.now()]).map_err(sql_err)?;
            Ok(Some(prop))
        })
    }

    pub fn outside(&self, ws: &Workspace) -> AppResult<OutsideChanges> {
        let pid = self.ready(ws)?.project_id;
        let since: Option<i64> = self.db.lock().query_row("SELECT MAX(approved_at) FROM context_approved WHERE project_id = ?", [&pid], |r| r.get(0)).map_err(sql_err)?;
        let Some(since) = since else { return Ok(OutsideChanges { changed: 0, since: None, truncated: false }) };
        let (files, truncated) = ws.files();
        let mut changed = 0;
        for f in files.iter().take(3000) {
            if f.starts_with(".orbyte/") {
                continue;
            }
            if let Ok(st) = std::fs::symlink_metadata(ws.root.join(f)) {
                let mtime = st.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as i64).unwrap_or(0);
                if st.is_file() && mtime > since + 2000 {
                    changed += 1;
                }
            }
        }
        Ok(OutsideChanges { changed, since: Some(since), truncated: truncated || files.len() > 3000 })
    }

    /// A model reply's fenced block becomes a pending STATE.md proposal (source `model`).
    pub fn draft_from_reply(&self, ws: &Workspace, reply: &str) -> AppResult<ContextProposal> {
        self.locked(ws, || {
            let pid = self.ready(ws)?.project_id;
            let d = draft::extract_draft(reply).ok_or_else(|| AppError::validation("The reply had no fenced markdown block to use as a draft"))?;
            let state = Self::read_disk(ws, &rel("STATE.md"))?;
            let content = carry_observed(&d, &lf(state.as_ref().map(|s| s.0.as_str()).unwrap_or("")));
            self.propose_locked(ws, &pid, ProposeReq { file: "STATE.md", content: &content, base_sha: state.as_ref().map(|s| s.1.as_str()), source: "model", task_id: None })
        })
    }

    pub fn projection_plan(&self, ws: &Workspace) -> AppResult<ProjectionPlan> {
        let pid = self.ready(ws)?.project_id;
        self.plan_projection(ws, &pid)
    }

    pub fn projection_apply(&self, ws: &Workspace, target: &str, before_sha: Option<&str>) -> AppResult<ProjectionItem> {
        self.locked(ws, || {
            let pid = self.ready(ws)?.project_id;
            let plan = self.plan_projection(ws, &pid)?;
            let item = plan.items.into_iter().find(|i| i.target == target).ok_or_else(|| AppError::validation("Nothing to project for that target"))?;
            if let Some(c) = &item.conflict {
                return Err(AppError::new(ErrorCode::Conflict, c.clone()));
            }
            if item.before_sha.as_deref() != before_sha {
                return Err(AppError::new(ErrorCode::Conflict, "The file changed after you reviewed the diff. Review it again."));
            }
            if item.mode == "noop" || item.mode == "none" {
                return Ok(item);
            }
            let (text, body_sha, _, _, _) = self.projected_text(ws, &pid, target)?;
            ws.write(item.path, &text.unwrap_or_default(), item.before_sha.as_deref())?;
            if target == "agents" {
                if let Some(b) = body_sha {
                    self.db.lock().execute("INSERT OR REPLACE INTO context_projection (project_id, target, body_sha, written_at) VALUES (?, ?, ?, ?)", params![pid, "agents", b, self.now()]).map_err(sql_err)?;
                }
            }
            Ok(ProjectionItem { mode: "noop", before_sha: None, diff: String::new(), ..item })
        })
    }

    pub fn projection_remove(&self, ws: &Workspace) -> AppResult<ProjectionItem> {
        self.locked(ws, || {
            let pid = self.ready(ws)?.project_id;
            let (content, sha) = Self::read_disk(ws, "AGENTS.md")?.ok_or_else(|| AppError::not_found("AGENTS.md does not exist"))?;
            let last = self.projection_body_sha(&pid, "agents");
            match remove_agents_block(&content, last.as_deref()) {
                BlockPlan::Conflict(c) => Err(AppError::new(ErrorCode::Conflict, c)),
                BlockPlan::Ok { after, .. } => {
                    ws.write("AGENTS.md", &after, Some(&sha))?;
                    self.db.lock().execute("DELETE FROM context_projection WHERE project_id = ? AND target = 'agents'", [&pid]).map_err(sql_err)?;
                    Ok(ProjectionItem { target: "agents", path: "AGENTS.md", mode: "replace", before_sha: None, diff: String::new(), conflict: None })
                }
            }
        })
    }

    pub fn restore(&self, ws: &Workspace, file: &str, sha: &str) -> AppResult<ContextProposal> {
        self.locked(ws, || {
            let pid = self.ready(ws)?.project_id;
            let snap: Option<String> = self.db.lock().query_row("SELECT content FROM context_snapshots WHERE project_id = ? AND file = ? AND sha256 = ?", params![pid, file, sha], |r| r.get(0)).optional().map_err(sql_err)?;
            let snap = snap.ok_or_else(|| AppError::not_found("That version is no longer kept"))?;
            let disk = Self::read_disk(ws, &rel(file))?;
            self.propose_locked(ws, &pid, ProposeReq { file: static_name(file), content: &snap, base_sha: disk.as_ref().map(|d| d.1.as_str()), source: "restore", task_id: None })
        })
    }

    pub fn proposals(&self, ws: &Workspace) -> AppResult<Vec<ContextProposal>> {
        let pid = self.ready(ws)?.project_id;
        let c = self.db.lock();
        let mut st = c.prepare("SELECT id, file, base_sha, new_sha, content, diff, source, redacted, state, created_at, decided_at, note FROM context_proposals WHERE project_id = ? ORDER BY created_at DESC LIMIT 100").map_err(sql_err)?;
        let rows = st.query_map([&pid], row_to_proposal).map_err(sql_err)?;
        Ok(rows.filter_map(Result::ok).collect())
    }

    pub fn history(&self, ws: &Workspace, file: &str) -> AppResult<Vec<HistoryEntry>> {
        let pid = self.ready(ws)?.project_id;
        let cur = Self::read_disk(ws, &rel(file)).ok().flatten().map(|d| d.1);
        let c = self.db.lock();
        let mut st = c.prepare("SELECT sha256, approved_at, source FROM context_snapshots WHERE project_id = ? AND file = ? ORDER BY approved_at DESC, rowid DESC").map_err(sql_err)?;
        let rows = st.query_map(params![pid, file], |r| Ok((r.get::<_, String>(0)?, r.get(1)?, r.get(2)?))).map_err(sql_err)?;
        Ok(rows.filter_map(Result::ok).map(|(sha, approved_at, source)| HistoryEntry { current: cur.as_deref() == Some(sha.as_str()), sha256: sha, approved_at, source }).collect())
    }

    pub fn disable(&self, ws: &Workspace) -> AppResult<()> {
        self.locked(ws, || {
            let Loaded::Ok(m) = Self::load_manifest(ws) else { return Err(AppError::not_found("Project memory is not set up for this folder")) };
            self.ensure_project(&m.project_id, ws)?;
            self.db.lock().execute("UPDATE context_projects SET enabled = 0 WHERE project_id = ?", [&m.project_id]).map_err(sql_err)?;
            Ok(())
        })
    }

    /// Moves `.orbyte/context` to the Recycle Bin (as Electron), or into Orbyte's own trash folder when that is not
    /// possible (a drive without one), then drops the records. Either way it can be recovered.
    pub fn remove(&self, ws: &Workspace) -> AppResult<()> {
        self.locked(ws, || {
            let m = Self::load_manifest(ws);
            if let Loaded::None = m {
                return Ok(());
            }
            let (abs, exists) = ws.resolve(CONTEXT_DIR, true)?;
            if !exists {
                return Err(AppError::not_found("The item no longer exists."));
            }
            if !(self.os_trash && orbyte_core::trash::to_trash(&abs).is_ok()) {
                std::fs::create_dir_all(&self.trash_dir)?;
                let dest = self.trash_dir.join(format!("context-{}-{}", self.now(), &uuid::Uuid::new_v4().simple().to_string()[..8]));
                if std::fs::rename(&abs, &dest).is_err() {
                    copy_tree(&abs, &dest)?;
                    std::fs::remove_dir_all(&abs)?;
                }
            }
            if let Loaded::Ok(m) = m {
                let c = self.db.lock();
                for t in ["context_approved", "context_snapshots", "context_proposals", "context_write_intents", "context_projects"] {
                    c.execute(&format!("DELETE FROM {t} WHERE project_id = ?"), [&m.project_id]).map_err(sql_err)?;
                }
            }
            Ok(())
        })
    }

    /// What a run would be given. Never fails for a missing or broken setup: it returns an empty digest with a flag.
    pub fn build_injection(&self, ws: &Workspace, budget: Option<usize>, handoff: Option<(String, String)>) -> ContextInjection {
        let budget = budget.unwrap_or(DIGEST_BUDGET);
        let none = |flag: Option<&str>| ContextInjection { text: String::new(), parts: vec![], dropped: vec![], flags: flag.map(|f| vec![f.to_string()]).unwrap_or_default(), blocked: None, handoff_from: None, budget };
        let pid = match Self::load_manifest(ws) {
            Loaded::None => return none(None),
            Loaded::Invalid(_) => return none(Some("project memory is off: invalid manifest")),
            Loaded::Ok(m) => m.project_id,
        };
        if self.ensure_project(&pid, ws).is_err() || self.enabled(&pid).ok().flatten() != Some(true) {
            return none(None);
        }
        let _ = self.recover(ws, &pid);
        let mut flags = vec![];
        let mut pick = |name: &str| -> Option<InjectionFile> {
            let d = match Self::read_disk(ws, &rel(name)) {
                Ok(d) => d,
                Err(_) => {
                    flags.push(format!("{name} unreadable: using the last approved version"));
                    None
                }
            };
            if let Some((c, sha)) = &d {
                if self.is_approved(&pid, name, sha) {
                    return Some(InjectionFile { text: c.clone(), sha256: Some(sha.clone()) });
                }
            }
            let snap = self.last_snapshot(&pid, name);
            if d.is_some() {
                flags.push(format!("{name} changed outside Orbyte{}", if snap.is_some() { ": using the last approved version" } else { ": not used until you accept it" }));
            }
            snap.map(|(sha, text)| InjectionFile { text, sha256: Some(sha) })
        };
        let project = pick("PROJECT.md");
        let state = pick("STATE.md");
        let decisions = pick("DECISIONS.md");
        build_digest(BuildInput { project, state, decisions, handoff, flags, budget: Some(budget) })
    }

    /// The approved memory, read only: no project row is created, nothing is recovered or written. For the memory
    /// MCP server, which runs as its own process next to the app.
    pub fn approved_view(&self, ws: &Workspace, budget: usize) -> ContextInjection {
        let none = |flag: Option<&str>| ContextInjection { text: String::new(), parts: vec![], dropped: vec![], flags: flag.map(|f| vec![f.to_string()]).unwrap_or_default(), blocked: None, handoff_from: None, budget };
        let pid = match Self::load_manifest(ws) {
            Loaded::None => return none(Some("no project memory in this folder")),
            Loaded::Invalid(_) => return none(Some("project memory is off: invalid manifest")),
            Loaded::Ok(m) => m.project_id,
        };
        if self.enabled(&pid).ok().flatten() != Some(true) {
            return none(Some("project memory is off for this folder"));
        }
        let mut flags = vec![];
        let mut pick = |name: &str| -> Option<InjectionFile> {
            let d = Self::read_disk(ws, &rel(name)).ok().flatten();
            if let Some((c, sha)) = &d {
                if self.is_approved(&pid, name, sha) {
                    return Some(InjectionFile { text: c.clone(), sha256: Some(sha.clone()) });
                }
                flags.push(format!("{name} has unreviewed changes: showing the last approved version"));
            }
            self.last_snapshot(&pid, name).map(|(sha, text)| InjectionFile { text, sha256: Some(sha) })
        };
        let project = pick("PROJECT.md");
        let state = pick("STATE.md");
        let decisions = pick("DECISIONS.md");
        build_digest(BuildInput { project, state, decisions, handoff: None, flags, budget: Some(budget) })
    }

    /// True when a STATE.md proposal is waiting (used by the automatic draft gate).
    pub fn pending_state_proposal(&self, ws: &Workspace) -> bool {
        self.proposals(ws).map(|ps| ps.iter().any(|p| p.file == "STATE.md" && p.state == "pending")).unwrap_or(false)
    }
}

fn row_to_proposal(r: &rusqlite::Row) -> rusqlite::Result<ContextProposal> {
    Ok(ContextProposal {
        id: r.get(0)?,
        file: r.get(1)?,
        base_sha: r.get(2)?,
        new_sha: r.get(3)?,
        content: r.get(4)?,
        diff: r.get(5)?,
        source: r.get(6)?,
        redacted: r.get::<_, i64>(7)? == 1,
        state: r.get(8)?,
        created_at: r.get(9)?,
        decided_at: r.get(10)?,
        note: r.get(11)?,
    })
}

/// A Windows junction or other reparse point (not reported as a symlink by std).
#[cfg(windows)]
pub(crate) fn is_reparse(st: &std::fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    st.file_attributes() & 0x400 != 0
}
#[cfg(not(windows))]
pub(crate) fn is_reparse(_st: &std::fs::Metadata) -> bool {
    false
}

pub(crate) fn copy_tree(from: &std::path::Path, to: &std::path::Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for e in std::fs::read_dir(from)? {
        let e = e?;
        let ft = e.file_type()?;
        if ft.is_symlink() {
            continue;
        }
        let dest = to.join(e.file_name());
        if ft.is_dir() {
            copy_tree(&e.path(), &dest)?;
        } else {
            std::fs::copy(e.path(), dest)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;
