//! The workspace file operations the agent engine needs (patch apply/revert, open file, to-dos, active file), with the
//! same path policy as src/main/fs-policy.ts and src/main/workspace.ts: workspace-relative paths only, no escaping the
//! root through links, no writes through links/junctions/short names or into `.git`, size and binary limits, and a
//! compare-and-swap on the file hash for every write (atomic temp file + rename).
use crate::util::sha256_hex;
use once_cell::sync::Lazy;
use orbyte_core::{AppError, AppResult, ErrorCode};
use regex::Regex;
use std::path::{Path, PathBuf};

pub const MAX_READ_BYTES: u64 = 5 * 1024 * 1024;
pub const MAX_REL_PATH: usize = 1024;
const MAX_SEGMENTS: usize = 64;

static RESERVED: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(\..*)?$").unwrap());

fn reject(why: &str) -> AppError {
    AppError::path_rejected(format!("Path rejected: {why}"))
}

/// Splits and vets a workspace-relative path. '' means the workspace root.
pub fn split_relative(rel: &str) -> AppResult<Vec<String>> {
    if rel.chars().count() > MAX_REL_PATH {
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
    let parts: Vec<String> = rel.split(['/', '\\']).map(str::to_string).collect();
    if parts.len() > MAX_SEGMENTS {
        return Err(reject("too deep"));
    }
    for p in &parts {
        if p.is_empty() || p == "." || p == ".." {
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
    Ok(parts)
}

fn norm(s: &str) -> String {
    if cfg!(windows) {
        s.to_lowercase()
    } else {
        s.to_string()
    }
}

/// Case-insensitive on Windows; separator-aware so C:\ws does not contain C:\ws2.
pub fn is_inside(root: &Path, candidate: &Path) -> bool {
    let sep = std::path::MAIN_SEPARATOR;
    let r = root.to_string_lossy();
    let r = norm(&if r.ends_with(sep) { r.to_string() } else { format!("{r}{sep}") });
    let c = norm(&candidate.to_string_lossy());
    c == r[..r.len() - 1] || c.starts_with(&r)
}

/// `realpath.native`: links, junctions and 8.3 names expanded; the `\\?\` prefix removed.
pub fn real_path(p: &Path) -> std::io::Result<PathBuf> {
    let c = std::fs::canonicalize(p)?;
    let s = c.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        return Ok(PathBuf::from(format!(r"\\{rest}")));
    }
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        return Ok(PathBuf::from(rest));
    }
    Ok(c)
}

#[derive(Debug)]
pub struct Resolved {
    pub abs: PathBuf,
    pub exists: bool,
}

#[derive(Debug)]
pub struct FileContent {
    pub content: String,
    pub hash: String,
    pub size: usize,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Encoding {
    Utf8,
    Utf8Bom,
    Utf16Le,
}

/// Decodes text or fails with BINARY. Only BOM-marked UTF-16LE is accepted.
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
    let lf = content.matches('\n').count() - crlf;
    Ok((content, enc, crlf > lf))
}

fn encode_text(content: &str, enc: Encoding, crlf: bool) -> Vec<u8> {
    let lf = content.replace("\r\n", "\n");
    let text = if crlf { lf.replace('\n', "\r\n") } else { lf };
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

/// One open folder. `root` is canonicalised on creation (the TS `openWorkspaceRoot`).
#[derive(Clone)]
pub struct Workspace {
    pub root: PathBuf,
    /// The root as the rest of the app knows it (used for the workspace key and event filtering).
    pub given_root: PathBuf,
}

impl Workspace {
    pub fn open(root: &Path) -> AppResult<Self> {
        let s = root.to_string_lossy();
        if cfg!(windows) && (s.starts_with(r"\\") || s.starts_with("//")) {
            return Err(reject("network and device paths are not supported"));
        }
        let real = real_path(root).map_err(|_| reject("folder not found"))?;
        if !real.is_dir() {
            return Err(reject("not a folder"));
        }
        Ok(Self { root: real, given_root: root.to_path_buf() })
    }

    pub fn resolve(&self, rel: &str, for_write: bool) -> AppResult<Resolved> {
        let parts = split_relative(rel)?;
        let join = |n: usize| parts[..n].iter().fold(self.root.clone(), |p, s| p.join(s));
        let mut i = parts.len();
        while i > 0 && std::fs::symlink_metadata(join(i)).is_err() {
            i -= 1;
        }
        let lexical = join(i);
        let real = real_path(&lexical).map_err(|_| reject("could not be resolved"))?;
        if !is_inside(&self.root, &real) {
            return Err(reject("outside the workspace"));
        }
        if for_write && norm(&real.to_string_lossy()) != norm(&lexical.to_string_lossy()) {
            return Err(reject("writes through links, junctions or short names are not allowed"));
        }
        let abs = parts[i..].iter().fold(real, |p, s| p.join(s));
        if for_write {
            let rel_canon = abs.strip_prefix(&self.root).map(|p| p.to_path_buf()).unwrap_or_default();
            let git = |s: &str| s.eq_ignore_ascii_case(".git");
            if parts.iter().any(|s| git(s)) || rel_canon.components().any(|c| git(&c.as_os_str().to_string_lossy())) {
                return Err(reject("Git metadata (.git) cannot be modified from the editor"));
            }
        }
        Ok(Resolved { abs, exists: i == parts.len() })
    }

    pub fn read(&self, rel: &str) -> AppResult<FileContent> {
        let r = self.resolve(rel, false)?;
        if !r.exists {
            return Err(AppError::not_found("File not found"));
        }
        let buf = read_bounded(&r.abs)?;
        let (content, _, _) = decode_text(&buf)?;
        Ok(FileContent { content, hash: sha256_hex(&buf), size: buf.len() })
    }

    fn current_hash(abs: &Path) -> AppResult<Option<String>> {
        match read_bounded(abs) {
            Ok(b) => Ok(Some(sha256_hex(&b))),
            Err(e) if e.code == ErrorCode::NotFound => Ok(None),
            Err(e) => Err(e),
        }
    }

    /// Writes with a compare-and-swap on the file's hash (`None` = the file must not exist).
    pub fn write(&self, rel: &str, content: &str, expected: Option<&str>) -> AppResult<String> {
        if rel.is_empty() {
            return Err(reject("empty"));
        }
        let target = self.resolve(rel, true)?;
        let parent = target.abs.parent().map(Path::to_path_buf).ok_or_else(|| reject("empty"))?;
        if !std::fs::symlink_metadata(&parent).map(|m| m.is_dir()).unwrap_or(false) {
            return Err(AppError::not_found("Parent folder does not exist"));
        }
        let mut enc = Encoding::Utf8;
        let mut crlf = content.contains("\r\n");
        let mut actual = None;
        if target.exists {
            let buf = read_bounded(&target.abs)?;
            actual = Some(sha256_hex(&buf));
            let (_, e, c) = decode_text(&buf)?;
            enc = e;
            crlf = c;
        }
        if actual.as_deref() != expected {
            return Err(AppError::new(ErrorCode::Conflict, "The file changed on disk since it was opened. Reload it before saving."));
        }
        let bytes = encode_text(content, enc, crlf);
        let name = target.abs.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
        let tmp = parent.join(format!(".{name}.orbyte-{}.tmp", &crate::util::new_id().replace('-', "")[..12]));
        let res = (|| -> AppResult<()> {
            use std::io::Write;
            let mut f = std::fs::OpenOptions::new().write(true).create_new(true).open(&tmp)?;
            f.write_all(&bytes)?;
            f.sync_all()?;
            drop(f);
            // The path must still resolve to the same place with no link on it, and the file must be unchanged.
            let again = self.resolve(rel, true)?;
            if norm(&again.abs.to_string_lossy()) != norm(&target.abs.to_string_lossy()) {
                return Err(AppError::path_rejected("Path changed during save"));
            }
            if Self::current_hash(&target.abs)?.as_deref() != expected {
                return Err(AppError::new(ErrorCode::Conflict, "The file changed on disk while saving. Reload it before saving."));
            }
            let mut last = None;
            for attempt in 0..5 {
                match std::fs::rename(&tmp, &target.abs) {
                    Ok(()) => return Ok(()),
                    Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied && attempt < 4 => {
                        last = Some(e);
                        std::thread::sleep(std::time::Duration::from_millis(50 * (attempt + 1)));
                    }
                    Err(e) => return Err(e.into()),
                }
            }
            Err(last.map(AppError::from).unwrap_or_else(|| AppError::internal("rename failed")))
        })();
        if res.is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
        res?;
        Ok(sha256_hex(&bytes))
    }

    /// Creates one folder; its parent must exist and the name must be free.
    pub fn mkdir(&self, rel: &str) -> AppResult<()> {
        if rel.is_empty() {
            return Err(reject("empty"));
        }
        let target = self.resolve(rel, true)?;
        if target.exists {
            return Err(AppError::new(ErrorCode::Conflict, "A file or folder with that name already exists."));
        }
        let parent_ok = target.abs.parent().map(|p| std::fs::symlink_metadata(p).map(|m| m.is_dir()).unwrap_or(false)).unwrap_or(false);
        if !parent_ok {
            return Err(AppError::not_found("Parent folder does not exist"));
        }
        std::fs::create_dir(&target.abs)?;
        Ok(())
    }

    /// Moves a file to the OS trash (recoverable), like Electron's `shell.trashItem`.
    pub async fn remove(&self, rel: &str) -> AppResult<()> {
        if rel.is_empty() {
            return Err(reject("empty"));
        }
        let target = self.resolve(rel, true)?;
        if !target.exists {
            return Err(AppError::not_found("The item no longer exists."));
        }
        trash(&target.abs).await
    }
}

/// Windows: the Recycle Bin through .NET (the path goes in an environment variable, never into the script text).
#[cfg(windows)]
pub async fn trash(abs: &Path) -> AppResult<()> {
    use orbyte_core::process::{run, RunOpts};
    let script = "Add-Type -AssemblyName Microsoft.VisualBasic; $p = $env:ORBYTE_TRASH_PATH; if (Test-Path -LiteralPath $p -PathType Container) { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p, 'OnlyErrorDialogs', 'SendToRecycleBin') } else { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, 'OnlyErrorDialogs', 'SendToRecycleBin') }";
    let opts = RunOpts { env: vec![("ORBYTE_TRASH_PATH".into(), abs.to_string_lossy().into_owned())], timeout: std::time::Duration::from_secs(30), ..Default::default() };
    let out = run("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], &opts, None).await.map_err(AppError::internal)?;
    if out.success() && !abs.exists() {
        Ok(())
    } else {
        Err(AppError::internal(format!("trash failed: {}", out.stderr.trim())))
    }
}

#[cfg(not(windows))]
pub async fn trash(_abs: &Path) -> AppResult<()> {
    Err(AppError::new(ErrorCode::ProviderFailed, "Deleting is not available here."))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn path_policy() {
        for bad in ["/etc/passwd", "C:/x", "a/../b", "a/./b", "con", "a/b.", "a:b", "x*", "a\u{1}"] {
            assert_eq!(split_relative(bad).unwrap_err().code, ErrorCode::PathRejected, "{bad}");
        }
        assert_eq!(split_relative("src/a.ts").unwrap(), vec!["src", "a.ts"]);
        let d = tempfile::tempdir().unwrap();
        let ws = Workspace::open(d.path()).unwrap();
        assert_eq!(ws.resolve(".git/config", true).unwrap_err().code, ErrorCode::PathRejected);
        assert!(ws.resolve(".git/config", false).is_ok());
    }

    #[test]
    fn write_is_compare_and_swap_and_keeps_encoding() {
        let d = tempfile::tempdir().unwrap();
        let ws = Workspace::open(d.path()).unwrap();
        let h = ws.write("a.txt", "one\ntwo\n", None).unwrap();
        assert_eq!(ws.write("a.txt", "x", None).unwrap_err().code, ErrorCode::Conflict);
        std::fs::write(d.path().join("b.txt"), b"\xef\xbb\xbfl1\r\nl2\r\n").unwrap();
        let b = ws.read("b.txt").unwrap();
        ws.write("b.txt", "l1\nl3\n", Some(&b.hash)).unwrap();
        assert_eq!(std::fs::read(d.path().join("b.txt")).unwrap(), b"\xef\xbb\xbfl1\r\nl3\r\n");
        assert_eq!(ws.read("a.txt").unwrap().hash, h);
        std::fs::write(d.path().join("bin"), b"a\0b").unwrap();
        assert_eq!(ws.read("bin").unwrap_err().code, ErrorCode::Binary);
        assert_eq!(ws.read("nope").unwrap_err().code, ErrorCode::NotFound);
        assert_eq!(ws.write("missing/x.txt", "x", None).unwrap_err().code, ErrorCode::NotFound);
        ws.mkdir("missing").unwrap();
        assert_eq!(ws.mkdir("missing").unwrap_err().code, ErrorCode::Conflict);
    }
}
