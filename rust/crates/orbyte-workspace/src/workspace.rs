//! Workspace file operations (twin of `src/main/workspace.ts`). All paths go through the policy; writes are atomic
//! with a hash check (R1, R2, R13, R17). Synchronous: handlers run these on a blocking thread.
use crate::policy::{reject, WorkspacePolicy, SEP};
use crate::retry::{real_sleep, with_lock_retry};
use base64::Engine;
use once_cell::sync::Lazy;
use orbyte_core::{AppError, AppResult, ErrorCode};
use regex::Regex;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::collections::VecDeque;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub const MAX_READ_BYTES: u64 = 5 * 1024 * 1024;
pub const MAX_BINARY_BYTES: u64 = 25 * 1024 * 1024;
pub const MAX_LIST_ENTRIES: usize = 5000;
pub const MAX_WALK_FILES: usize = 20_000;
pub const MAX_SEARCH_MATCHES: usize = 500;
const MAX_SEARCH_FILE_BYTES: u64 = 1024 * 1024;
const SKIP_DIRS: [&str; 4] = [".git", "node_modules", ".hg", ".svn"];

pub fn sha256(buf: &[u8]) -> String {
    hex::encode(Sha256::digest(buf))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Encoding {
    Utf8,
    Utf8bom,
    Utf16le,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Eol {
    Lf,
    Crlf,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Decoded {
    pub content: String,
    pub encoding: Encoding,
    pub eol: Eol,
}

const UTF8_BOM: [u8; 3] = [0xef, 0xbb, 0xbf];
const UTF16LE_BOM: [u8; 2] = [0xff, 0xfe];

/// Decode text or fail with BINARY. Only BOM-marked UTF-16LE is accepted; other UTF-16 looks binary (NUL bytes).
pub fn decode_text(buf: &[u8]) -> AppResult<Decoded> {
    let (content, encoding) = if buf.starts_with(&UTF16LE_BOM) {
        let body = &buf[2..];
        if body.len() % 2 != 0 {
            return Err(AppError::new(ErrorCode::Binary, "File is not valid UTF-16 text"));
        }
        let units: Vec<u16> = body.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
        let s = String::from_utf16(&units).map_err(|_| AppError::new(ErrorCode::Binary, "File is not valid UTF-16 text"))?;
        (s, Encoding::Utf16le)
    } else {
        let has_bom = buf.starts_with(&UTF8_BOM);
        let body = if has_bom { &buf[3..] } else { buf };
        if body[..body.len().min(8192)].contains(&0) {
            return Err(AppError::new(ErrorCode::Binary, "Binary files cannot be opened in the editor"));
        }
        let s = std::str::from_utf8(body).map_err(|_| AppError::new(ErrorCode::Binary, "File is not valid UTF-8 text"))?;
        (s.to_string(), if has_bom { Encoding::Utf8bom } else { Encoding::Utf8 })
    };
    let crlf = content.matches("\r\n").count();
    let lf = content.matches('\n').count() - crlf;
    Ok(Decoded { content, encoding, eol: if crlf > lf { Eol::Crlf } else { Eol::Lf } })
}

/// Encode with the file's original encoding, normalising every line ending to its original EOL.
pub fn encode_text(content: &str, encoding: Encoding, eol: Eol) -> Vec<u8> {
    let lf = content.replace("\r\n", "\n");
    let text = if eol == Eol::Crlf { lf.replace('\n', "\r\n") } else { lf };
    match encoding {
        Encoding::Utf16le => {
            let mut out = UTF16LE_BOM.to_vec();
            for u in text.encode_utf16() {
                out.extend_from_slice(&u.to_le_bytes());
            }
            out
        }
        Encoding::Utf8bom => {
            let mut out = UTF8_BOM.to_vec();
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

fn join_rel(parent: &str, name: &str) -> String {
    if parent.is_empty() {
        name.to_string()
    } else {
        format!("{parent}/{name}")
    }
}

/// Approximates JavaScript's `localeCompare` (ICU root collation) for file names: case-insensitive first, then
/// lowercase before uppercase.
pub fn locale_cmp(a: &str, b: &str) -> Ordering {
    a.to_lowercase().cmp(&b.to_lowercase()).then_with(|| b.cmp(a))
}

/// JavaScript `String.prototype.trim` (also strips U+FEFF).
fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

/// First `n` UTF-16 code units, as JavaScript's `slice(0, n)` (never splits a character here).
fn js_slice(s: &str, n: usize) -> String {
    let mut units = 0;
    let mut out = String::new();
    for c in s.chars() {
        units += c.len_utf16();
        if units > n {
            break;
        }
        out.push(c);
    }
    out
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct DirEntry {
    pub name: String,
    pub path: String,
    pub kind: &'static str,
}
#[derive(Debug, Clone, Serialize)]
pub struct ListResult {
    pub entries: Vec<DirEntry>,
    pub truncated: bool,
}
#[derive(Debug, Clone, Serialize)]
pub struct FileContent {
    pub path: String,
    pub content: String,
    pub encoding: Encoding,
    pub eol: Eol,
    pub hash: String,
    pub size: u64,
}
#[derive(Debug, Clone, Serialize)]
pub struct BinaryContent {
    pub path: String,
    pub base64: String,
    pub size: u64,
}
#[derive(Debug, Clone, Serialize)]
pub struct FilesResult {
    pub files: Vec<String>,
    pub truncated: bool,
}
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct SearchMatch {
    pub path: String,
    pub line: usize,
    pub text: String,
}
#[derive(Debug, Clone, Serialize)]
pub struct SearchResult {
    pub matches: Vec<SearchMatch>,
    pub truncated: bool,
}
#[derive(Debug, Clone, Serialize)]
pub struct WriteResult {
    pub hash: String,
    pub size: u64,
}

pub type PathHook = Arc<dyn Fn(&Path) -> AppResult<()> + Send + Sync>;

#[derive(Clone, Default)]
pub struct Hooks {
    pub log: Option<Arc<dyn Fn(&str) + Send + Sync>>,
    /// Test seam: runs after the temp file is written, before the pre-rename re-checks.
    pub before_commit: Option<Arc<dyn Fn() + Send + Sync>>,
    /// Moves an absolute path to the OS trash. Absent = delete is unavailable.
    pub trash: Option<PathHook>,
    /// Shows an absolute path in the OS file manager. Absent = reveal is unavailable.
    pub reveal: Option<PathHook>,
}

pub struct Workspace {
    pub policy: WorkspacePolicy,
    pub hooks: Hooks,
}

fn kind_of(ft: &std::fs::FileType) -> &'static str {
    if ft.is_symlink() {
        "link"
    } else if ft.is_dir() {
        "dir"
    } else if ft.is_file() {
        "file"
    } else {
        "other"
    }
}

fn read_dir_entries(abs: &Path) -> AppResult<Vec<(String, std::fs::FileType)>> {
    let mut out = vec![];
    for d in std::fs::read_dir(abs)? {
        let d = d?;
        let ft = d.file_type()?;
        out.push((d.file_name().to_string_lossy().into_owned(), ft));
    }
    Ok(out)
}

impl Workspace {
    pub fn new(policy: WorkspacePolicy, hooks: Hooks) -> Self {
        Self { policy, hooks }
    }
    pub fn root(&self) -> &Path {
        self.policy.root()
    }

    fn log(&self, m: &str) {
        match &self.hooks.log {
            Some(l) => l(m),
            None => orbyte_core::redact::log("warn", m),
        }
    }

    pub fn list(&self, rel: &str) -> AppResult<ListResult> {
        let r = self.policy.resolve_for_read(rel)?;
        if !r.exists {
            return Err(AppError::not_found("Folder not found"));
        }
        // Git's own folder is not project content: hidden like in every other editor.
        let mut dirents = read_dir_entries(&r.abs)?;
        dirents.retain(|(name, _)| !name.eq_ignore_ascii_case(".git"));
        let truncated = dirents.len() > MAX_LIST_ENTRIES;
        let mut entries: Vec<DirEntry> = dirents
            .into_iter()
            .take(MAX_LIST_ENTRIES)
            .map(|(name, ft)| DirEntry { path: join_rel(rel, &name), name, kind: kind_of(&ft) })
            .collect();
        entries.sort_by(|a, b| (b.kind == "dir").cmp(&(a.kind == "dir")).then_with(|| locale_cmp(&a.name, &b.name)));
        Ok(ListResult { entries, truncated })
    }

    /// Every regular file path (bounded), skipping .git and node_modules; links are not followed.
    pub fn files(&self) -> FilesResult {
        let mut out = vec![];
        let mut queue = VecDeque::from([String::new()]);
        let mut truncated = false;
        while let Some(dir) = queue.pop_front() {
            if truncated {
                break;
            }
            let dirents = match self.policy.resolve_for_read(&dir) {
                Ok(r) if r.exists => match read_dir_entries(&r.abs) {
                    Ok(d) => d,
                    Err(_) => continue, // an unreadable or rejected folder is skipped, not fatal
                },
                _ => continue,
            };
            let mut dirents = dirents;
            dirents.sort_by(|a, b| locale_cmp(&a.0, &b.0));
            for (name, ft) in dirents {
                let rel = join_rel(&dir, &name);
                if ft.is_dir() && !ft.is_symlink() {
                    if !SKIP_DIRS.contains(&name.as_str()) {
                        queue.push_back(rel);
                    }
                } else if ft.is_file() && !ft.is_symlink() {
                    if out.len() >= MAX_WALK_FILES {
                        truncated = true;
                        break;
                    }
                    out.push(rel);
                }
            }
        }
        FilesResult { files: out, truncated }
    }

    /// Literal text search over text files (bounded).
    pub fn search(&self, query: &str, case_sensitive: bool) -> SearchResult {
        let needle = if case_sensitive { query.to_string() } else { query.to_lowercase() };
        let mut matches = vec![];
        let all = self.files();
        let mut truncated = all.truncated;
        for rel in &all.files {
            if matches.len() >= MAX_SEARCH_MATCHES {
                truncated = true;
                break;
            }
            let content = (|| -> AppResult<Option<String>> {
                let r = self.policy.resolve_for_read(rel)?;
                if !r.exists || std::fs::metadata(&r.abs)?.len() > MAX_SEARCH_FILE_BYTES {
                    return Ok(None);
                }
                Ok(Some(decode_text(&std::fs::read(&r.abs)?)?.content))
            })();
            let Ok(Some(content)) = content else { continue }; // binary, unreadable or rejected: not searchable
            for (i, raw) in content.split('\n').enumerate() {
                let line = raw.strip_suffix('\r').unwrap_or(raw);
                let hit = if case_sensitive { line.contains(&needle) } else { line.to_lowercase().contains(&needle) };
                if !hit {
                    continue;
                }
                matches.push(SearchMatch { path: rel.clone(), line: i + 1, text: js_slice(js_trim(line), 300) });
                if matches.len() >= MAX_SEARCH_MATCHES {
                    break;
                }
            }
        }
        SearchResult { matches, truncated }
    }

    pub fn read(&self, rel: &str) -> AppResult<FileContent> {
        let r = self.policy.resolve_for_read(rel)?;
        if !r.exists {
            return Err(AppError::not_found("File not found"));
        }
        let buf = read_bounded(&r.abs)?;
        let d = decode_text(&buf)?;
        Ok(FileContent { path: rel.to_string(), content: d.content, encoding: d.encoding, eol: d.eol, hash: sha256(&buf), size: buf.len() as u64 })
    }

    /// Raw bytes of a file for the viewers (images, Office files, notebooks), same path policy, up to 25 MB.
    pub fn read_binary(&self, rel: &str) -> AppResult<BinaryContent> {
        let r = self.policy.resolve_for_read(rel)?;
        if !r.exists {
            return Err(AppError::not_found("File not found"));
        }
        let st = std::fs::metadata(&r.abs)?;
        if !st.is_file() {
            return Err(AppError::path_rejected("Not a regular file"));
        }
        if st.len() > MAX_BINARY_BYTES {
            return Err(AppError::new(ErrorCode::TooLarge, format!("File is larger than {} MB", MAX_BINARY_BYTES / 1024 / 1024)));
        }
        let buf = std::fs::read(&r.abs)?;
        Ok(BinaryContent { path: rel.to_string(), base64: base64::engine::general_purpose::STANDARD.encode(&buf), size: buf.len() as u64 })
    }

    fn current_hash(abs: &Path) -> AppResult<Option<String>> {
        match std::fs::metadata(abs) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            _ => Ok(Some(sha256(&read_bounded(abs)?))),
        }
    }

    pub fn write(&self, rel: &str, content: &str, expected_hash: Option<&str>) -> AppResult<WriteResult> {
        if rel.is_empty() {
            return Err(reject("empty"));
        }
        let target = self.policy.resolve_for_write(rel)?;
        let parent = target.abs.parent().map(Path::to_path_buf).unwrap_or_default();
        if !std::fs::symlink_metadata(&parent).map(|m| m.is_dir()).unwrap_or(false) {
            return Err(AppError::not_found("Parent folder does not exist"));
        }
        let mut encoding = Encoding::Utf8;
        let mut eol = if content.contains("\r\n") { Eol::Crlf } else { Eol::Lf };
        let mut actual: Option<String> = None;
        if target.exists {
            let buf = read_bounded(&target.abs)?;
            actual = Some(sha256(&buf));
            let d = decode_text(&buf)?;
            encoding = d.encoding;
            eol = d.eol;
        }
        if actual.as_deref() != expected_hash {
            return Err(AppError::new(ErrorCode::Conflict, "The file changed on disk since it was opened. Reload it before saving."));
        }

        let bytes = encode_text(content, encoding, eol);
        let base = target.abs.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let rand = &uuid::Uuid::new_v4().simple().to_string()[..12];
        let tmp = parent.join(format!(".{base}.orbyte-{rand}.tmp"));
        let mut guard = TmpGuard { path: tmp.clone(), committed: false };
        {
            let mut fh = std::fs::OpenOptions::new().write(true).create_new(true).open(&tmp)?;
            fh.write_all(&bytes)?;
            fh.sync_all()?;
        }
        if target.exists {
            preserve_acl(&target.abs, &tmp)?;
        }
        if let Some(f) = &self.hooks.before_commit {
            f();
        }
        // P2-3: the path must still resolve to the same place with no link on it, and the file must be unchanged.
        let again = self.policy.resolve_for_write(rel)?;
        if again.abs.to_string_lossy().to_lowercase() != target.abs.to_string_lossy().to_lowercase() {
            return Err(AppError::path_rejected("Path changed during save"));
        }
        if Self::current_hash(&target.abs)?.as_deref() != expected_hash {
            return Err(AppError::new(ErrorCode::Conflict, "The file changed on disk while saving. Reload it before saving."));
        }
        with_lock_retry(&format!("rename {rel}"), || std::fs::rename(&tmp, &target.abs), &|m| self.log(m), &real_sleep)?;
        guard.committed = true;
        Ok(WriteResult { hash: sha256(&bytes), size: bytes.len() as u64 })
    }

    /// Creates one folder; its parent must exist and the name must be free.
    pub fn mkdir(&self, rel: &str) -> AppResult<()> {
        if rel.is_empty() {
            return Err(reject("empty"));
        }
        let target = self.policy.resolve_for_write(rel)?;
        if target.exists {
            return Err(AppError::new(ErrorCode::Conflict, "A file or folder with that name already exists."));
        }
        if !parent_is_dir(&target.abs) {
            return Err(AppError::not_found("Parent folder does not exist"));
        }
        std::fs::create_dir(&target.abs)?;
        Ok(())
    }

    /// Renames or moves inside the workspace. Never overwrites.
    pub fn rename(&self, from: &str, to: &str) -> AppResult<()> {
        if from.is_empty() || to.is_empty() {
            return Err(reject("empty"));
        }
        let src = self.policy.resolve_for_write(from)?;
        let dst = self.policy.resolve_for_write(to)?;
        if !src.exists {
            return Err(AppError::not_found("The item no longer exists."));
        }
        let (s, d) = (src.abs.to_string_lossy().to_string(), dst.abs.to_string_lossy().to_string());
        let case_only = s != d && s.to_lowercase() == d.to_lowercase();
        if dst.exists && !case_only {
            return Err(AppError::new(ErrorCode::Conflict, "A file or folder with that name already exists."));
        }
        if d.to_lowercase().starts_with(&format!("{}{SEP}", s.to_lowercase())) {
            return Err(AppError::path_rejected("A folder cannot be moved into itself."));
        }
        if !parent_is_dir(&dst.abs) {
            return Err(AppError::not_found("Destination folder does not exist"));
        }
        with_lock_retry(&format!("rename {from}"), || std::fs::rename(&src.abs, &dst.abs), &|m| self.log(m), &real_sleep)?;
        Ok(())
    }

    /// Moves to the OS trash (recoverable). Needs the trash hook.
    pub fn remove(&self, rel: &str) -> AppResult<()> {
        if rel.is_empty() {
            return Err(reject("empty"));
        }
        let Some(trash) = &self.hooks.trash else {
            return Err(AppError::new(ErrorCode::ProviderFailed, "Deleting is not available here."));
        };
        let target = self.policy.resolve_for_write(rel)?;
        if !target.exists {
            return Err(AppError::not_found("The item no longer exists."));
        }
        trash(&target.abs)
    }

    /// Shows an existing item in the OS file manager. Never opens or runs it.
    pub fn reveal(&self, rel: &str) -> AppResult<()> {
        let Some(reveal) = &self.hooks.reveal else {
            return Err(AppError::new(ErrorCode::ProviderFailed, "Revealing is not available here."));
        };
        let target = self.policy.resolve_for_write(rel)?;
        if !target.exists {
            return Err(AppError::not_found("The item no longer exists."));
        }
        reveal(&target.abs)
    }
}

fn parent_is_dir(abs: &Path) -> bool {
    abs.parent().and_then(|p| std::fs::symlink_metadata(p).ok()).map(|m| m.is_dir()).unwrap_or(false)
}

struct TmpGuard {
    path: PathBuf,
    committed: bool,
}
impl Drop for TmpGuard {
    fn drop(&mut self) {
        if !self.committed {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

// ---- Windows ACL preservation -------------------------------------------------------------------------------

#[cfg(windows)]
fn system32() -> PathBuf {
    PathBuf::from(std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into())).join("System32")
}

#[cfg(windows)]
const PS_COPY_DACL: &str = "$s=(Get-Acl -LiteralPath $env:ORB_FROM).GetSecurityDescriptorSddlForm('Access');\
$b=Get-Acl -LiteralPath $env:ORB_TO;$b.SetSecurityDescriptorSddlForm($s,\"Access\");Set-Acl -LiteralPath $env:ORB_TO -AclObject $b";

/// Runs a future from synchronous code: on a runtime's blocking thread, or on a private runtime when there is none.
#[cfg(windows)]
fn block_on<F: std::future::Future>(f: F) -> F::Output {
    match tokio::runtime::Handle::try_current() {
        Ok(h) => h.block_on(f),
        Err(_) => tokio::runtime::Builder::new_current_thread().enable_all().build().expect("runtime").block_on(f),
    }
}

static ACE: Lazy<Regex> = Lazy::new(|| Regex::new(r"[^\s:]+:(\([^)]*\))+").unwrap());

/// True when icacls output lists any explicit (non-inherited) ACE.
pub fn has_custom_ace(icacls_stdout: &str) -> bool {
    ACE.find_iter(icacls_stdout).any(|m| !m.as_str().contains("(I)"))
}

/// True when a Windows file has any explicit (non-inherited) ACE, i.e. a rename would silently reset its permissions.
#[cfg(windows)]
pub fn has_custom_acl(file: &Path) -> Result<bool, String> {
    use orbyte_core::process::{run, RunOpts};
    let opts = RunOpts { timeout: std::time::Duration::from_secs(10), ..Default::default() };
    let icacls = system32().join("icacls.exe");
    let r = block_on(run(&icacls.to_string_lossy(), [file.as_os_str()], &opts, None)).map_err(|e| e.to_string())?;
    if r.code != Some(0) {
        return Err(format!("icacls failed ({:?})", r.code));
    }
    Ok(has_custom_ace(&r.stdout))
}

/// Windows: a rename gives the new file the folder's inherited ACL, dropping explicit grants/denies on the old file.
/// If the target has any explicit ACE, copy its DACL onto the temp file first. Fails closed.
#[cfg(windows)]
fn preserve_acl(from: &Path, to: &Path) -> AppResult<()> {
    use orbyte_core::process::{run, RunOpts};
    let fail = || AppError::new(ErrorCode::Internal, "Could not preserve the file permissions, so the save was refused");
    match has_custom_acl(from) {
        Ok(false) => return Ok(()),
        Ok(true) => {}
        Err(_) => return Err(fail()),
    }
    let utf16: Vec<u8> = PS_COPY_DACL.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
    let enc = base64::engine::general_purpose::STANDARD.encode(utf16);
    let opts = RunOpts {
        timeout: std::time::Duration::from_secs(20),
        env: vec![("ORB_FROM".into(), from.to_string_lossy().into_owned()), ("ORB_TO".into(), to.to_string_lossy().into_owned())],
        ..Default::default()
    };
    let ps = system32().join("WindowsPowerShell").join("v1.0").join("powershell.exe");
    match block_on(run(&ps.to_string_lossy(), ["-NoProfile", "-NonInteractive", "-EncodedCommand", enc.as_str()], &opts, None)) {
        Ok(r) if r.code == Some(0) => Ok(()),
        _ => Err(fail()),
    }
}

#[cfg(not(windows))]
fn preserve_acl(_from: &Path, _to: &Path) -> AppResult<()> {
    Ok(())
}
