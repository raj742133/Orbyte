//! Patch engine (patch/engine.ts). Pure matching/diff plus a staged-approval store. `prepare` never touches disk;
//! `apply` needs an explicit approval and re-checks the base hash, so a stale patch is blocked (CONFLICT). The diff is
//! generated here, never taken from the model.
use crate::util::sha256_hex;
use crate::ws::Workspace;
use orbyte_core::{AppError, AppResult, ErrorCode};
use parking_lot::Mutex;
use std::collections::{HashMap, HashSet};

pub const MAX_PATCH_TEXT: usize = 1024 * 1024;
pub const MAX_DIFF_LINES: usize = 20_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PatchOp {
    pub path: String,
    /// Exact text to find. Empty means "create this file" (it must not exist).
    pub search: String,
    pub replace: String,
}

fn lf(s: &str) -> String {
    s.replace("\r\n", "\n")
}
fn trim_trailing(l: &str) -> &str {
    l.trim_end_matches([' ', '\t'])
}

/// Exact SEARCH match first; fallback ignores only trailing spaces/tabs per line and EOL style. Ambiguity is rejected.
pub fn apply_search_replace(content: &str, search: &str, replace: &str) -> AppResult<String> {
    if search.is_empty() {
        return Err(AppError::validation("SEARCH text is empty"));
    }
    if search.chars().count() > MAX_PATCH_TEXT || replace.chars().count() > MAX_PATCH_TEXT {
        return Err(AppError::new(ErrorCode::TooLarge, "Patch text is too large"));
    }
    let text = lf(content);
    let s = lf(search);
    let exact: Vec<usize> = {
        let mut v = vec![];
        let mut from = 0;
        while let Some(i) = text[from..].find(&s) {
            v.push(from + i);
            // Overlapping matches count too (JS indexOf from i + 1).
            from += i + text[from + i..].chars().next().map(char::len_utf8).unwrap_or(1);
            if from > text.len() {
                break;
            }
        }
        v
    };
    if exact.len() > 1 {
        return Err(AppError::validation(format!("SEARCH text is ambiguous ({} matches)", exact.len())));
    }
    if exact.len() == 1 {
        return Ok(format!("{}{}{}", &text[..exact[0]], lf(replace), &text[exact[0] + s.len()..]));
    }
    let tl: Vec<&str> = text.split('\n').collect();
    let stripped: Vec<String> = s.split('\n').map(|l| trim_trailing(l).to_string()).collect();
    let mut hits = vec![];
    let mut i = 0;
    while i + stripped.len() <= tl.len() {
        if stripped.iter().enumerate().all(|(j, line)| trim_trailing(tl[i + j]) == line) {
            hits.push(i);
        }
        i += 1;
    }
    if hits.is_empty() {
        return Err(AppError::not_found("SEARCH text was not found"));
    }
    if hits.len() > 1 {
        return Err(AppError::validation(format!("SEARCH text is ambiguous ({} matches)", hits.len())));
    }
    let at = hits[0];
    let rep = lf(replace);
    let mut out: Vec<&str> = tl[..at].to_vec();
    out.extend(rep.split('\n'));
    out.extend_from_slice(&tl[at + stripped.len()..]);
    Ok(out.join("\n"))
}

/// Minimal unified-style diff (LCS over lines), generated in trusted code.
pub fn make_diff(path: &str, before: &str, after: &str) -> AppResult<String> {
    let (lb, la) = (lf(before), lf(after));
    let a: Vec<&str> = lb.split('\n').collect();
    let b: Vec<&str> = la.split('\n').collect();
    if a.len() > MAX_DIFF_LINES || b.len() > MAX_DIFF_LINES {
        return Err(AppError::new(ErrorCode::TooLarge, "File is too large to diff"));
    }
    let w = b.len() + 1;
    let mut dp = vec![0u32; (a.len() + 1) * w];
    for i in (0..a.len()).rev() {
        for j in (0..b.len()).rev() {
            dp[i * w + j] = if a[i] == b[j] { dp[(i + 1) * w + j + 1] + 1 } else { dp[(i + 1) * w + j].max(dp[i * w + j + 1]) };
        }
    }
    let mut lines = vec![format!("--- a/{path}"), format!("+++ b/{path}")];
    let (mut i, mut j) = (0, 0);
    while i < a.len() || j < b.len() {
        if i < a.len() && j < b.len() && a[i] == b[j] {
            lines.push(format!(" {}", a[i]));
            i += 1;
            j += 1;
        } else if j < b.len() && (i == a.len() || dp[i * w + j + 1] >= dp[(i + 1) * w + j]) {
            lines.push(format!("+{}", b[j]));
            j += 1;
        } else {
            lines.push(format!("-{}", a[i]));
            i += 1;
        }
    }
    Ok(lines.join("\n"))
}

// ---- shared/diff-blocks.ts ----------------------------------------------------------------------------------------

fn is_change(l: &str) -> bool {
    (l.starts_with('-') && !l.starts_with("--- ")) || (l.starts_with('+') && !l.starts_with("+++ "))
}

/// Body lines of the diff (headers dropped), each tagged with its block index (-1 for unchanged lines).
pub fn diff_blocks(diff: &str) -> Vec<(&str, i64)> {
    let mut out = vec![];
    let mut block = -1i64;
    let mut in_run = false;
    for line in diff.split('\n') {
        if line.starts_with("--- ") || line.starts_with("+++ ") {
            continue;
        }
        if is_change(line) {
            if !in_run {
                block += 1;
            }
            in_run = true;
            out.push((line, block));
        } else {
            in_run = false;
            out.push((line, -1));
        }
    }
    out
}

pub fn count_blocks(diff: &str) -> i64 {
    diff_blocks(diff).iter().fold(0, |n, x| n.max(x.1 + 1))
}

/// The file text with only the kept blocks applied (skipped blocks keep their old lines).
pub fn apply_blocks(diff: &str, keep: &HashSet<i64>, eol: &str) -> String {
    let mut lines = vec![];
    for (line, block) in diff_blocks(diff) {
        let body = line.get(1..).unwrap_or("");
        if block < 0 || (if line.starts_with('+') { keep.contains(&block) } else { !keep.contains(&block) }) {
            lines.push(body);
        }
    }
    lines.join(eol)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PatchState {
    Pending,
    Approved,
    Rejected,
    Applied,
    Failed,
    Reverted,
}
impl PatchState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Approved => "approved",
            Self::Rejected => "rejected",
            Self::Applied => "applied",
            Self::Failed => "failed",
            Self::Reverted => "reverted",
        }
    }
}

#[derive(Debug, Clone)]
pub struct StagedPatch {
    pub id: String,
    pub path: String,
    pub base_hash: Option<String>,
    /// Checkpoint: the file before the patch; None when the patch creates the file.
    pub before: Option<String>,
    pub new_content: String,
    pub new_hash: String,
    pub diff: String,
    pub state: PatchState,
    pub error: Option<String>,
}

pub struct PatchEngine {
    ws: Workspace,
    staged: Mutex<HashMap<String, StagedPatch>>,
}

impl PatchEngine {
    pub fn new(ws: Workspace) -> Self {
        Self { ws, staged: Mutex::new(HashMap::new()) }
    }

    pub fn get(&self, id: &str) -> AppResult<StagedPatch> {
        self.staged.lock().get(id).cloned().ok_or_else(|| AppError::not_found("Patch not found"))
    }

    pub fn prepare(&self, op: &PatchOp) -> AppResult<StagedPatch> {
        let (before, base_hash, exists) = match self.ws.read(&op.path) {
            Ok(f) => (f.content, Some(f.hash), true),
            Err(e) if e.code == ErrorCode::NotFound => (String::new(), None, false),
            Err(e) => return Err(e),
        };
        let after = if op.search.is_empty() {
            if exists {
                return Err(AppError::new(ErrorCode::Conflict, "Cannot create: the file already exists"));
            }
            if op.replace.chars().count() > MAX_PATCH_TEXT {
                return Err(AppError::new(ErrorCode::TooLarge, "Patch text is too large"));
            }
            lf(&op.replace)
        } else {
            if !exists {
                return Err(AppError::not_found("File not found"));
            }
            apply_search_replace(&before, &op.search, &op.replace)?
        };
        let p = StagedPatch {
            id: crate::util::new_id(),
            path: op.path.clone(),
            base_hash,
            diff: make_diff(&op.path, &before, &after)?,
            before: exists.then_some(before),
            new_hash: sha256_hex(after.as_bytes()),
            new_content: after,
            state: PatchState::Pending,
            error: None,
        };
        self.staged.lock().insert(p.id.clone(), p.clone());
        Ok(p)
    }

    fn transition(&self, id: &str, from: PatchState, to: PatchState) -> AppResult<StagedPatch> {
        let mut g = self.staged.lock();
        let p = g.get_mut(id).ok_or_else(|| AppError::not_found("Patch not found"))?;
        if p.state != from {
            return Err(AppError::validation(format!("Patch is {}, not {}", p.state.as_str(), from.as_str())));
        }
        p.state = to;
        Ok(p.clone())
    }
    pub fn approve(&self, id: &str) -> AppResult<StagedPatch> {
        self.transition(id, PatchState::Pending, PatchState::Approved)
    }
    pub fn reject(&self, id: &str) -> AppResult<StagedPatch> {
        self.transition(id, PatchState::Pending, PatchState::Rejected)
    }

    /// Creates the missing folders above a new file, one level at a time through the workspace policy.
    fn ensure_parents(&self, rel: &str) -> AppResult<()> {
        let parts: Vec<&str> = rel.split(['/', '\\']).filter(|s| !s.is_empty()).collect();
        let mut cur = String::new();
        for part in &parts[..parts.len().saturating_sub(1)] {
            cur = if cur.is_empty() { part.to_string() } else { format!("{cur}/{part}") };
            match self.ws.mkdir(&cur) {
                Ok(()) => {}
                Err(e) if e.code == ErrorCode::Conflict => {}
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }

    pub fn apply(&self, id: &str) -> AppResult<StagedPatch> {
        let p = {
            let mut g = self.staged.lock();
            let p = g.get_mut(id).ok_or_else(|| AppError::not_found("Patch not found"))?;
            if p.state != PatchState::Approved {
                return Err(AppError::new(ErrorCode::PermissionDenied, format!("Patch is {}; it must be approved first", p.state.as_str())));
            }
            p.state = PatchState::Applied; // claim first so a double apply cannot write twice
            p.clone()
        };
        let res = (|| {
            if p.base_hash.is_none() {
                self.ensure_parents(&p.path)?;
            }
            self.ws.write(&p.path, &p.new_content, p.base_hash.as_deref())
        })();
        match res {
            Ok(_) => Ok(p),
            Err(e) => {
                if let Some(x) = self.staged.lock().get_mut(id) {
                    x.state = PatchState::Failed;
                    x.error = Some(e.message.clone());
                }
                Err(e)
            }
        }
    }

    /// Restores the checkpoint of an applied patch; refuses if the file changed since (CONFLICT).
    pub async fn revert(&self, id: &str) -> AppResult<StagedPatch> {
        let p = self.get(id)?;
        if p.state != PatchState::Applied {
            return Err(AppError::validation(format!("Patch is {}, not applied", p.state.as_str())));
        }
        revert_file(&self.ws, &p.path, p.before.as_deref(), &p.new_hash).await?;
        let mut g = self.staged.lock();
        let x = g.get_mut(id).ok_or_else(|| AppError::not_found("Patch not found"))?;
        x.state = PatchState::Reverted;
        Ok(x.clone())
    }

    /// Keeps only some change blocks of a pending patch (per-hunk accept).
    pub fn narrow(&self, id: &str, keep: &[i64]) -> AppResult<StagedPatch> {
        let mut g = self.staged.lock();
        let p = g.get_mut(id).ok_or_else(|| AppError::not_found("Patch not found"))?;
        if p.state != PatchState::Pending {
            return Err(AppError::validation(format!("Patch is {}, not pending", p.state.as_str())));
        }
        let before = p.before.clone().unwrap_or_default();
        let full = make_diff(&p.path, &before, &p.new_content)?;
        let eol = if p.new_content.contains("\r\n") { "\r\n" } else { "\n" };
        let after = apply_blocks(&full, &keep.iter().copied().collect(), eol);
        p.new_hash = sha256_hex(after.as_bytes());
        p.diff = make_diff(&p.path, &before, &after)?;
        p.new_content = after;
        Ok(p.clone())
    }
}

/// Restores one file: CONFLICT if it changed since the agent wrote it, NOT_FOUND if it is gone.
pub async fn revert_file(ws: &Workspace, path: &str, before: Option<&str>, new_hash: &str) -> AppResult<()> {
    let now = ws.read(path)?;
    if now.hash != new_hash {
        return Err(AppError::new(ErrorCode::Conflict, format!("{path} changed after the agent wrote it; not reverting")));
    }
    match before {
        None => ws.remove(path).await,
        Some(b) => ws.write(path, b, Some(new_hash)).map(|_| ()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn search_replace_rules() {
        assert_eq!(apply_search_replace("a\nb\nc", "b", "B").unwrap(), "a\nB\nc");
        assert_eq!(apply_search_replace("a  \r\nb\t\nc", "a\nb", "x").unwrap(), "x\nc");
        assert_eq!(apply_search_replace("x x", "x", "y").unwrap_err().message, "SEARCH text is ambiguous (2 matches)");
        assert_eq!(apply_search_replace("aaa", "aa", "b").unwrap_err().message, "SEARCH text is ambiguous (2 matches)");
        assert_eq!(apply_search_replace("abc", "zz", "y").unwrap_err().code, ErrorCode::NotFound);
        assert_eq!(apply_search_replace("abc", "", "y").unwrap_err().code, ErrorCode::Validation);
    }

    #[test]
    fn diff_and_blocks() {
        let d = make_diff("f", "a\nb\nc\nd", "a\nB\nc\nD").unwrap();
        assert_eq!(d, "--- a/f\n+++ b/f\n a\n+B\n-b\n c\n+D\n-d");
        assert_eq!(count_blocks(&d), 2);
        assert_eq!(apply_blocks(&d, &[0].into_iter().collect(), "\n"), "a\nB\nc\nd");
        assert_eq!(apply_blocks(&d, &[1].into_iter().collect(), "\n"), "a\nb\nc\nD");
    }

    #[tokio::test]
    async fn prepare_apply_revert_and_stale() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join("a.txt"), "hello\nworld\n").unwrap();
        let e = PatchEngine::new(Workspace::open(d.path()).unwrap());
        let p = e.prepare(&PatchOp { path: "a.txt".into(), search: "world".into(), replace: "there".into() }).unwrap();
        assert!(p.diff.contains("-world") && p.diff.contains("+there"));
        assert_eq!(std::fs::read_to_string(d.path().join("a.txt")).unwrap(), "hello\nworld\n");
        assert_eq!(e.apply(&p.id).unwrap_err().code, ErrorCode::PermissionDenied);
        e.approve(&p.id).unwrap();
        e.apply(&p.id).unwrap();
        assert_eq!(std::fs::read_to_string(d.path().join("a.txt")).unwrap(), "hello\nthere\n");
        e.revert(&p.id).await.unwrap();
        assert_eq!(std::fs::read_to_string(d.path().join("a.txt")).unwrap(), "hello\nworld\n");
        // Stale: the file changes between prepare and apply.
        let q = e.prepare(&PatchOp { path: "a.txt".into(), search: "hello".into(), replace: "bye".into() }).unwrap();
        std::fs::write(d.path().join("a.txt"), "hello\nchanged\n").unwrap();
        e.approve(&q.id).unwrap();
        assert_eq!(e.apply(&q.id).unwrap_err().code, ErrorCode::Conflict);
        assert_eq!(e.get(&q.id).unwrap().state, PatchState::Failed);
        // Create in a new folder; refuse to create an existing file; refuse paths outside.
        let c = e.prepare(&PatchOp { path: "docs/new/x.md".into(), search: "".into(), replace: "# x\n".into() }).unwrap();
        e.approve(&c.id).unwrap();
        e.apply(&c.id).unwrap();
        assert!(d.path().join("docs/new/x.md").is_file());
        assert_eq!(e.prepare(&PatchOp { path: "a.txt".into(), search: "".into(), replace: "x".into() }).unwrap_err().code, ErrorCode::Conflict);
        assert_eq!(e.prepare(&PatchOp { path: "../x".into(), search: "".into(), replace: "x".into() }).unwrap_err().code, ErrorCode::PathRejected);
        assert_eq!(e.prepare(&PatchOp { path: ".git/config".into(), search: "".into(), replace: "x".into() }).map(|p| e.approve(&p.id).and_then(|_| e.apply(&p.id))).unwrap().unwrap_err().code, ErrorCode::PathRejected);
    }

    #[test]
    fn narrow_keeps_selected_blocks() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join("a.txt"), "a\nb\nc\nd").unwrap();
        let e = PatchEngine::new(Workspace::open(d.path()).unwrap());
        let p = e.prepare(&PatchOp { path: "a.txt".into(), search: "a\nb\nc\nd".into(), replace: "a\nB\nc\nD".into() }).unwrap();
        let n = e.narrow(&p.id, &[1]).unwrap();
        assert_eq!(n.new_content, "a\nb\nc\nD");
        e.approve(&p.id).unwrap();
        e.apply(&p.id).unwrap();
        assert_eq!(std::fs::read_to_string(d.path().join("a.txt")).unwrap(), "a\nb\nc\nD");
    }
}
