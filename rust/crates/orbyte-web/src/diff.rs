//! Full-file line diff (port of `makeDiff` in `patch/engine.ts`) and change blocks (`shared/diff-blocks.ts`), so the
//! IDE bridge numbers blocks exactly like the approval card in the renderer.
use orbyte_core::{AppError, AppResult, ErrorCode};
use std::collections::HashSet;

pub const MAX_DIFF_LINES: usize = 20_000;

pub fn make_diff(path: &str, before: &str, after: &str) -> AppResult<String> {
    let before = before.replace("\r\n", "\n");
    let after = after.replace("\r\n", "\n");
    let a: Vec<&str> = before.split('\n').collect();
    let b: Vec<&str> = after.split('\n').collect();
    if a.len() > MAX_DIFF_LINES || b.len() > MAX_DIFF_LINES {
        return Err(AppError::new(ErrorCode::TooLarge, "File is too large to diff"));
    }
    let (n, m) = (a.len(), b.len());
    let mut dp = vec![0u32; (n + 1) * (m + 1)];
    let at = |i: usize, j: usize| i * (m + 1) + j;
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            dp[at(i, j)] = if a[i] == b[j] { dp[at(i + 1, j + 1)] + 1 } else { dp[at(i + 1, j)].max(dp[at(i, j + 1)]) };
        }
    }
    let mut lines = vec![format!("--- a/{path}"), format!("+++ b/{path}")];
    let (mut i, mut j) = (0, 0);
    while i < n || j < m {
        if i < n && j < m && a[i] == b[j] {
            lines.push(format!(" {}", a[i]));
            i += 1;
            j += 1;
        } else if j < m && (i == n || dp[at(i, j + 1)] >= dp[at(i + 1, j)]) {
            lines.push(format!("+{}", b[j]));
            j += 1;
        } else {
            lines.push(format!("-{}", a[i]));
            i += 1;
        }
    }
    Ok(lines.join("\n"))
}

fn is_change(l: &str) -> bool {
    (l.starts_with('-') && !l.starts_with("--- ")) || (l.starts_with('+') && !l.starts_with("+++ "))
}

/// Body lines of the diff (headers dropped), each with its block index (-1 for unchanged lines).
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

pub fn count_blocks(diff: &str) -> usize {
    diff_blocks(diff).iter().map(|(_, b)| b + 1).max().unwrap_or(0).max(0) as usize
}

/// The file text with only the kept blocks applied (skipped blocks keep their old lines).
pub fn apply_blocks(diff: &str, keep: &HashSet<usize>, eol: &str) -> String {
    let mut lines = vec![];
    for (line, block) in diff_blocks(diff) {
        let body = line.get(1..).unwrap_or("");
        if block < 0 {
            lines.push(body);
        } else {
            let kept = keep.contains(&(block as usize));
            if if line.starts_with('+') { kept } else { !kept } {
                lines.push(body);
            }
        }
    }
    lines.join(eol)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn diff_and_blocks() {
        let d = make_diff("a.txt", "one\ntwo\nthree\nfour\nfive\n", "one\nTWO\nthree\nfour\nFIVE\n").unwrap();
        assert!(d.starts_with("--- a/a.txt\n+++ b/a.txt\n one\n"));
        assert_eq!(count_blocks(&d), 2);
        assert_eq!(apply_blocks(&d, &[1].into(), "\n"), "one\ntwo\nthree\nfour\nFIVE\n");
        assert_eq!(apply_blocks(&d, &[0, 1].into(), "\n"), "one\nTWO\nthree\nfour\nFIVE\n");
    }
}
