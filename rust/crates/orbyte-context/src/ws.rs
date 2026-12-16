//! The few workspace file operations project memory needs, with the same rules as `src/main/workspace.ts` and
//! `src/main/fs-policy.ts`: workspace-relative `/` paths only, no escaping the root, no writes through links,
//! junctions or short names, `.git` read-only, reads capped, atomic writes with a compare-and-swap on the file hash,
//! and the file's encoding and line endings kept.
use crate::sha256_hex;
use orbyte_core::{AppError, AppResult, ErrorCode};
use once_cell::sync::Lazy;
use regex::Regex;
use std::path::{Path, PathBuf};

pub const MAX_READ_BYTES: u64 = 5 * 1024 * 1024;
pub const MAX_WALK_FILES: usize = 20_000;
pub const MAX_REL_PATH: usize = 1024;
const MAX_SEGMENTS: usize = 64;
const SKIP_DIRS: &[&str] = &[".git", "node_modules", ".hg", ".svn"];

static RESERVED: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(\..*)?$").unwrap());

fn reject(why: &str) -> AppError {
    AppError::path_rejected(format!("Path rejected: {why}"))
}

/// `realpath.native` without the `\\?\` prefix Windows adds (UNC paths keep theirs and are refused by callers).
pub fn canonical(p: &Path) -> std::io::Result<PathBuf> {
    let c = std::fs::canonicalize(p)?;
    #[cfg(windows)]
    {
        let s = c.to_string_lossy();
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            if !rest.starts_with("UNC\\") {
                return Ok(PathBuf::from(rest));
            }
        }
    }
    Ok(c)
}

/// Split and vet a workspace-relative path. `""` is the root.
pub fn split_relative(rel: &str) -> AppResult<Vec<String>> {
    if rel.len() > MAX_REL_PATH {
        return Err(reject("too long"));
    }
    if rel.is_empty() {
        return Ok(vec![]);
    }
    if rel.chars().any(|c| (c as u32) < 0x20) {
        return Err(reject("control character"));
    }
    if rel.starts_with('/') || rel.starts_with('\\') {
        return Err(reject("absolute or UNC path"));
    }
    let b = rel.as_bytes();
    if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
        return Err(reject("drive path"));
    }
    let parts: Vec<&str> = rel.split(['/', '\\']).collect();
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
        if p.chars().any(|c| "<>\"|?*".contains(c)) {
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

fn norm_case(p: &Path) -> String {
    let s = p.to_string_lossy().to_string();
    if cfg!(windows) {
        s.to_lowercase()
    } else {
        s
    }
}

/// Separator-aware containment, case-insensitive on Windows.
pub fn is_inside(root: &Path, cand: &Path) -> bool {
    let sep = std::path::MAIN_SEPARATOR;
    let mut r = norm_case(root);
    if !r.ends_with(sep) {
        r.push(sep);
    }
    let c = norm_case(cand);
    c == r[..r.len() - 1] || c.starts_with(&r)
}

pub struct FileContent {
    pub content: String,
    pub hash: String,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Encoding {
    Utf8,
    Utf8Bom,
    Utf16Le,
}

/// Text or `BINARY`; only BOM-marked UTF-16LE is accepted.
fn decode_text(buf: &[u8]) -> AppResult<(String, Encoding, bool)> {
    let (content, enc) = if buf.starts_with(&[0xff, 0xfe]) {
        let body = &buf[2..];
        if body.len() % 2 != 0 {
            return Err(AppError::new(ErrorCode::Binary, "File is not valid UTF-16 text"));
        }
        let units: Vec<u16> = body.chunks(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
        (String::from_utf16(&units).map_err(|_| AppError::new(ErrorCode::Binary, "File is not valid UTF-16 text"))?, Encoding::Utf16Le)
    } else {
        let bom = buf.starts_with(&[0xef, 0xbb, 0xbf]);
        let body = if bom { &buf[3..] } else { buf };
        if body[..body.len().min(8192)].contains(&0) {
            return Err(AppError::new(ErrorCode::Binary, "Binary files cannot be opened in the editor"));
        }
        let s = std::str::from_utf8(body).map_err(|_| AppError::new(ErrorCode::Binary, "File is not valid UTF-8 text"))?;
        (s.to_string(), if bom { Encoding::Utf8Bom } else { Encoding::Utf8 })
    };
    let crlf = content.matches("\r\n").count();
    let lfs = content.matches('\n').count() - crlf;
    Ok((content, enc, crlf > lfs))
}

fn encode_text(content: &str, enc: Encoding, crlf: bool) -> Vec<u8> {
    let l = content.replace("\r\n", "\n");
    let text = if crlf { l.replace('\n', "\r\n") } else { l };
    match enc {
        Encoding::Utf16Le => {
            let mut out = vec![0xff, 0xfe];
            for u in text.encode_utf16() {
                out.extend_from_slice(&u.to_le_bytes());
            }
            out
        }
        Encoding::Utf8Bom => {
            let mut out = vec![0xef, 0xbb, 0xbf];
            out.extend_from_slice(text.as_bytes());
            out
        }
        Encoding::Utf8 => text.into_bytes(),
    }
}

fn read_bounded(abs: &Path) -> AppResult<Vec<u8>> {
    let st = std::fs::metadata(abs)?;
    if st.is_dir() {
        return Err(AppError::path_rejected("Path is a folder"));
    }
    if !st.is_file() {
        return Err(AppError::path_rejected("Not a regular file"));
    }
    if st.len() > MAX_READ_BYTES {
        return Err(AppError::new(ErrorCode::TooLarge, format!("File is larger than {} MB", MAX_READ_BYTES / 1024 / 1024)));
    }
    Ok(std::fs::read(abs)?)
}

/// One open folder. `root` must be canonical (see [`Workspace::open`]).
#[derive(Clone, Debug)]
pub struct Workspace {
    pub root: PathBuf,
}

impl Workspace {
    /// Canonicalizes a folder; refuses UNC and device paths.
    pub fn open(dir: &Path) -> AppResult<Self> {
        let s = dir.to_string_lossy();
        if cfg!(windows) && (s.starts_with(r"\\") || s.starts_with("//")) && !s.starts_with(r"\\?\") {
            return Err(reject("network and device paths are not supported"));
        }
        let real = canonical(dir).map_err(|_| reject("folder not found"))?;
        if cfg!(windows) && real.to_string_lossy().starts_with(r"\\") {
            return Err(reject("network and device paths are not supported"));
        }
        if !real.is_dir() {
            return Err(reject("not a folder"));
        }
        Ok(Self { root: real })
    }

    /// `(absolute path, exists)`. Reads allow links that stay inside; writes allow no link, junction or short name.
    pub fn resolve(&self, rel: &str, for_write: bool) -> AppResult<(PathBuf, bool)> {
        let parts = split_relative(rel)?;
        let mut i = parts.len();
        let join = |n: usize| parts[..n].iter().fold(self.root.clone(), |p, s| p.join(s));
        while i > 0 && std::fs::symlink_metadata(join(i)).is_err() {
            i -= 1;
        }
        let lexical = join(i);
        let real = canonical(&lexical).map_err(|_| reject("could not be resolved"))?;
        if !is_inside(&self.root, &real) {
            return Err(reject("outside the workspace"));
        }
        if for_write && norm_case(&real) != norm_case(&lexical) {
            return Err(reject("writes through links, junctions or short names are not allowed"));
        }
        let abs = parts[i..].iter().fold(real, |p, s| p.join(s));
        if for_write {
            let rel_canon: Vec<String> = abs.strip_prefix(&self.root).map(|r| r.components().map(|c| c.as_os_str().to_string_lossy().to_string()).collect()).unwrap_or_default();
            if parts.iter().chain(rel_canon.iter()).any(|s| s.eq_ignore_ascii_case(".git")) {
                return Err(reject("Git metadata (.git) cannot be modified from the editor"));
            }
        }
        Ok((abs, i == parts.len()))
    }

    pub fn read(&self, rel: &str) -> AppResult<FileContent> {
        let (abs, exists) = self.resolve(rel, false)?;
        if !exists {
            return Err(AppError::not_found("File not found"));
        }
        let buf = read_bounded(&abs)?;
        let (content, _, _) = decode_text(&buf)?;
        Ok(FileContent { content, hash: sha256_hex(&buf) })
    }

    fn current_hash(abs: &Path) -> AppResult<Option<String>> {
        match read_bounded(abs) {
            Ok(b) => Ok(Some(sha256_hex(&b))),
            Err(e) if e.code == ErrorCode::NotFound => Ok(None),
            Err(e) => Err(e),
        }
    }

    /// Atomic write; `expected_hash` is the hash of the bytes the caller saw (`None` = the file must not exist).
    pub fn write(&self, rel: &str, content: &str, expected_hash: Option<&str>) -> AppResult<String> {
        if rel.is_empty() {
            return Err(reject("empty"));
        }
        let (abs, exists) = self.resolve(rel, true)?;
        let parent = abs.parent().ok_or_else(|| reject("empty"))?.to_path_buf();
        if !std::fs::symlink_metadata(&parent).map(|m| m.is_dir()).unwrap_or(false) {
            return Err(AppError::not_found("Parent folder does not exist"));
        }
        let mut enc = Encoding::Utf8;
        let mut crlf = content.contains("\r\n");
        let mut actual = None;
        if exists {
            let buf = read_bounded(&abs)?;
            actual = Some(sha256_hex(&buf));
            let (_, e, c) = decode_text(&buf)?;
            enc = e;
            crlf = c;
        }
        if actual.as_deref() != expected_hash {
            return Err(AppError::new(ErrorCode::Conflict, "The file changed on disk since it was opened. Reload it before saving."));
        }
        let bytes = encode_text(content, enc, crlf);
        let name = abs.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
        let tmp = parent.join(format!(".{name}.orbyte-{}.tmp", &uuid::Uuid::new_v4().simple().to_string()[..12]));
        let result = (|| -> AppResult<()> {
            {
                use std::io::Write;
                let mut f = std::fs::OpenOptions::new().write(true).create_new(true).open(&tmp)?;
                f.write_all(&bytes)?;
                f.sync_all()?;
            }
            let (again, _) = self.resolve(rel, true)?;
            if norm_case(&again) != norm_case(&abs) {
                return Err(AppError::path_rejected("Path changed during save"));
            }
            if Self::current_hash(&abs)?.as_deref() != expected_hash {
                return Err(AppError::new(ErrorCode::Conflict, "The file changed on disk while saving. Reload it before saving."));
            }
            let mut tries = 0;
            loop {
                match std::fs::rename(&tmp, &abs) {
                    Ok(()) => return Ok(()),
                    Err(e) if tries < 5 && e.kind() == std::io::ErrorKind::PermissionDenied => {
                        tries += 1;
                        std::thread::sleep(std::time::Duration::from_millis(50 * tries));
                    }
                    Err(e) => return Err(e.into()),
                }
            }
        })();
        if result.is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
        result.map(|_| sha256_hex(&bytes))
    }

    pub fn mkdir(&self, rel: &str) -> AppResult<()> {
        if rel.is_empty() {
            return Err(reject("empty"));
        }
        let (abs, exists) = self.resolve(rel, true)?;
        if exists {
            return Err(AppError::new(ErrorCode::Conflict, "A file or folder with that name already exists."));
        }
        if !abs.parent().map(|p| p.is_dir()).unwrap_or(false) {
            return Err(AppError::not_found("Parent folder does not exist"));
        }
        std::fs::create_dir(&abs)?;
        Ok(())
    }

    /// Every file (breadth first, sorted per folder, heavy folders skipped), as `/` paths.
    pub fn files(&self) -> (Vec<String>, bool) {
        let mut out = vec![];
        let mut queue = std::collections::VecDeque::from([String::new()]);
        let mut truncated = false;
        while let Some(dir) = queue.pop_front() {
            if truncated {
                break;
            }
            let Ok((abs, true)) = self.resolve(&dir, false) else { continue };
            let Ok(rd) = std::fs::read_dir(&abs) else { continue };
            let mut ents: Vec<_> = rd.filter_map(Result::ok).collect();
            ents.sort_by_key(|e| e.file_name());
            for e in ents {
                let name = e.file_name().to_string_lossy().to_string();
                let rel = if dir.is_empty() { name.clone() } else { format!("{dir}/{name}") };
                let Ok(ft) = e.file_type() else { continue };
                if ft.is_dir() {
                    if !SKIP_DIRS.contains(&name.as_str()) {
                        queue.push_back(rel);
                    }
                } else if ft.is_file() {
                    if out.len() >= MAX_WALK_FILES {
                        truncated = true;
                        break;
                    }
                    out.push(rel);
                }
            }
        }
        (out, truncated)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn path_policy_rejects_escapes() {
        for bad in ["../x", "/abs", "C:/x", "a/../b", "a:b", "con", "x.", "a//b", "a\u{1}b"] {
            assert!(split_relative(bad).is_err(), "{bad}");
        }
        assert_eq!(split_relative("a/b.md").unwrap(), vec!["a", "b.md"]);
    }

    #[test]
    fn write_is_compare_and_swap_and_keeps_crlf() {
        let d = tempfile::tempdir().unwrap();
        let ws = Workspace::open(d.path()).unwrap();
        let h = ws.write("a.md", "x\r\ny\r\n", None).unwrap();
        assert!(ws.write("a.md", "z", None).is_err());
        let h2 = ws.write("a.md", "one\ntwo\n", Some(&h)).unwrap();
        assert_eq!(std::fs::read(d.path().join("a.md")).unwrap(), b"one\r\ntwo\r\n");
        assert_eq!(ws.read("a.md").unwrap().hash, h2);
        assert_eq!(ws.write(".git/config", "x", None).unwrap_err().code, ErrorCode::PathRejected);
    }
}
