//! Workspace path policy (SECURITY R1, R2, P2-1, P2-2), the twin of `src/main/fs-policy.ts`.
//! Every renderer-supplied path goes through here. Paths from the renderer are always workspace-relative,
//! '/'-separated. Fail closed on anything odd.
use once_cell::sync::Lazy;
use orbyte_core::{AppError, AppResult};
use regex::Regex;
use std::path::{Path, PathBuf};

const IS_WIN: bool = cfg!(windows);
static RESERVED: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(\..*)?$").unwrap());
static DRIVE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[a-zA-Z]:").unwrap());
pub const MAX_REL_PATH: usize = 1024;
const MAX_SEGMENTS: usize = 64;
#[cfg(windows)]
pub const SEP: char = '\\';
#[cfg(not(windows))]
pub const SEP: char = '/';

fn is_git_dir(segment: &str) -> bool {
    segment.eq_ignore_ascii_case(".git")
}

pub(crate) fn reject(why: &str) -> AppError {
    AppError::path_rejected(format!("Path rejected: {why}"))
}

/// Length as JavaScript counts it (UTF-16 code units), for limits shared with the Zod schemas.
pub fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// Split and vet a workspace-relative path. '' means the workspace root.
pub fn split_relative(rel: &str) -> AppResult<Vec<String>> {
    if js_len(rel) > MAX_REL_PATH {
        return Err(reject("too long"));
    }
    if rel.is_empty() {
        return Ok(vec![]);
    }
    if rel.chars().any(|c| (c as u32) <= 0x1f) {
        return Err(reject("control character"));
    }
    if rel.starts_with('/') || rel.starts_with('\\') {
        return Err(reject("absolute or UNC path"));
    }
    if DRIVE.is_match(rel) {
        return Err(reject("drive path"));
    }
    let parts: Vec<&str> = rel.split(['\\', '/']).collect();
    if parts.len() > MAX_SEGMENTS {
        return Err(reject("too deep"));
    }
    for p in &parts {
        if p.is_empty() || *p == "." || *p == ".." {
            return Err(reject("empty, \".\" or \"..\" segment"));
        }
        if p.contains(':') {
            return Err(reject("\":\" in segment (drive or alternate data stream)"));
        }
        if p.chars().any(|c| matches!(c, '<' | '>' | '"' | '|' | '?' | '*')) {
            return Err(reject("reserved character"));
        }
        if p.ends_with('.') || p.ends_with(' ') {
            return Err(reject("trailing dot or space"));
        }
        if RESERVED.is_match(p) {
            return Err(reject("reserved device name"));
        }
    }
    Ok(parts.into_iter().map(String::from).collect())
}

fn norm(s: &str) -> String {
    if IS_WIN {
        s.to_lowercase()
    } else {
        s.to_string()
    }
}

/// Case-insensitive on Windows; separator-aware so C:\ws does not contain C:\ws2.
pub fn is_inside(root: &str, candidate: &str) -> bool {
    let r = norm(&if root.ends_with(SEP) { root.to_string() } else { format!("{root}{SEP}") });
    let c = norm(candidate);
    c == r[..r.len() - SEP.len_utf8()] || c.starts_with(&r)
}

fn exists(p: &Path) -> bool {
    std::fs::symlink_metadata(p).is_ok()
}

/// `realpath.native`: links, junctions and 8.3 names expanded; no `\\?\` prefix for ordinary drive paths.
pub fn realpath(p: &Path) -> std::io::Result<PathBuf> {
    dunce::canonicalize(p)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Resolved {
    /// Absolute canonical path (nearest existing ancestor realpath + remaining segments).
    pub abs: PathBuf,
    /// True when the full path exists.
    pub exists: bool,
}

#[derive(Debug, Clone)]
pub struct WorkspacePolicy {
    root: PathBuf,
}

impl WorkspacePolicy {
    /// `root` must already be a canonical absolute path (see `open_workspace_root`).
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }
    pub fn root(&self) -> &Path {
        &self.root
    }
    /// For reads: links are allowed only if they resolve inside the root.
    pub fn resolve_for_read(&self, rel: &str) -> AppResult<Resolved> {
        self.resolve(rel, false)
    }
    /// For writes: no symlinks/junctions anywhere on the path (v1 rule), and inside the root.
    pub fn resolve_for_write(&self, rel: &str) -> AppResult<Resolved> {
        self.resolve(rel, true)
    }

    fn resolve(&self, rel: &str, for_write: bool) -> AppResult<Resolved> {
        let parts = split_relative(rel)?;
        let join = |n: usize| parts[..n].iter().fold(self.root.clone(), |acc, p| acc.join(p));
        // Nearest existing ancestor (P2-1): never fall back to an unresolved path.
        let mut i = parts.len();
        while i > 0 && !exists(&join(i)) {
            i -= 1;
        }
        let lexical = join(i);
        let real = realpath(&lexical).map_err(|_| reject("could not be resolved"))?;
        let root_s = self.root.to_string_lossy().to_string();
        let real_s = real.to_string_lossy().to_string();
        if !is_inside(&root_s, &real_s) {
            return Err(reject("outside the workspace"));
        }
        // realpath expands links, junctions and 8.3 names (P2-2). Any difference means a reparse point or short
        // name is on the path: refuse for writes (R2).
        let lex_s = lexical.to_string_lossy().to_string();
        if for_write && norm(&real_s) != norm(&lex_s) {
            return Err(reject("writes through links, junctions or short names are not allowed"));
        }
        let abs = parts[i..].iter().fold(real, |acc, p| acc.join(p));
        // Git metadata is read-only from the editor: a written .git/config could add filters or hooks that Git runs
        // later. Checked on both the requested and the canonical segments.
        if for_write {
            let abs_s = abs.to_string_lossy().to_string();
            let rest = if abs_s.len() > root_s.len() && abs_s.is_char_boundary(root_s.len()) { &abs_s[root_s.len()..] } else { "" };
            if parts.iter().any(|p| is_git_dir(p)) || rest.split(SEP).any(is_git_dir) {
                return Err(AppError::path_rejected("Path rejected: Git metadata (.git) cannot be modified from the editor"));
            }
        }
        Ok(Resolved { abs, exists: i == parts.len() })
    }
}

/// Canonicalize a user-chosen workspace folder. Rejects UNC and device paths.
pub fn open_workspace_root(dir: &Path) -> AppResult<PathBuf> {
    let s = dir.to_string_lossy();
    if IS_WIN && (s.starts_with("\\\\") || s.starts_with("//")) {
        return Err(reject("network and device paths are not supported"));
    }
    let real = realpath(dir).map_err(|_| reject("folder not found"))?;
    if IS_WIN && real.to_string_lossy().starts_with("\\\\") {
        return Err(reject("network and device paths are not supported"));
    }
    let st = std::fs::symlink_metadata(&real)?;
    if !st.is_dir() {
        return Err(reject("not a folder"));
    }
    Ok(real)
}

#[cfg(test)]
mod tests {
    use super::*;
    use orbyte_core::ErrorCode;

    const BAD: &[&str] = &[
        "..", "../x", "a/../../x", "a/./b", "./a", "a//b", "a/", "/etc/passwd", "\\Windows", "\\\\server\\share\\x", "\\\\?\\C:\\x",
        "\\\\.\\PhysicalDrive0", "//server/share", "C:\\Windows\\win.ini", "c:x", "file.txt:stream", "file.txt::$DATA", "CON", "con.txt",
        "a/NUL", "nul.tar.gz", "COM1", "lpt9.log", "CONIN$", "trailing.", "trailing ", "a\0b", "a\nb", "a<b", "a|b", "what?", "star*",
    ];
    const GOOD: &[&str] = &["", "a", "src/main.ts", "a\\b", ".gitignore", "con-fig.ts", "console.log", "COM10", "a b/c d.txt", "ünïcödé/文件.md"];

    #[test]
    fn split_relative_rejects_and_accepts() {
        let mut bad: Vec<String> = BAD.iter().map(|s| s.to_string()).collect();
        bad.push("x".repeat(1025));
        bad.push(vec!["a"; 65].join("/"));
        for p in &bad {
            assert_eq!(split_relative(p).unwrap_err().code, ErrorCode::PathRejected, "{p:?}");
        }
        for p in GOOD {
            assert!(split_relative(p).is_ok(), "{p:?}");
        }
    }

    #[test]
    fn is_inside_is_separator_aware() {
        if cfg!(windows) {
            assert!(is_inside("C:\\ws", "C:\\ws\\a"));
            assert!(is_inside("C:\\ws", "C:\\ws"));
            assert!(!is_inside("C:\\ws", "C:\\ws2\\a"));
            assert!(!is_inside("C:\\ws", "C:\\"));
            assert!(is_inside("C:\\WS", "c:\\ws\\A"));
        } else {
            assert!(is_inside("/ws", "/ws/a"));
            assert!(!is_inside("/ws", "/ws2/a"));
        }
    }
}
