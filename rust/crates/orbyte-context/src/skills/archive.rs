//! Safe, in-memory reader for a GitHub commit tarball (.tar.gz). Nothing is written to disk here and nothing is
//! executed. The archive is untrusted (SECURITY R12): links, traversal, odd entry types, oversized content and bombs
//! are refused.
use once_cell::sync::Lazy;
use orbyte_core::{AppError, AppResult, ErrorCode};
use regex::Regex;
use std::collections::HashMap;
use std::collections::HashSet;
use std::io::Read;

#[derive(Debug, Clone, Copy)]
pub struct ArchiveLimits {
    pub max_unpacked_bytes: usize,
    pub max_entries: usize,
    pub max_file_bytes: usize,
    pub max_path_chars: usize,
}

pub const DEFAULT_LIMITS: ArchiveLimits = ArchiveLimits { max_unpacked_bytes: 50 * 1024 * 1024, max_entries: 2000, max_file_bytes: 2 * 1024 * 1024, max_path_chars: 240 };

#[derive(Debug, Clone)]
pub struct ArchiveFile {
    /// Forward-slash relative path with the archive's top-level folder removed.
    pub path: String,
    pub data: Vec<u8>,
}

#[derive(Debug, Clone, Default)]
pub struct Archive {
    pub files: Vec<ArchiveFile>,
    /// Commit SHA from the pax global header GitHub writes, when present.
    pub commit: Option<String>,
    pub has_submodules: bool,
    /// Files over the per-file limit. They are left out of the install.
    pub skipped: Vec<String>,
}

static RESERVED: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$").unwrap());

/// Validates one archive path. Returns the normalised relative path.
pub fn safe_rel_path(raw: &str, max_chars: usize) -> AppResult<String> {
    let bad = |why: &str| AppError::path_rejected(format!("The archive has an unsafe path ({why})."));
    if raw.is_empty() || raw.chars().count() > max_chars {
        return Err(bad("empty or too long"));
    }
    if raw.chars().any(|c| (c as u32) < 0x20) {
        return Err(bad("control character"));
    }
    if raw.contains('\\') {
        return Err(bad("backslash"));
    }
    if raw.starts_with('/') {
        return Err(bad("absolute"));
    }
    if raw.contains(':') {
        return Err(bad("drive or stream"));
    }
    let segs: Vec<&str> = raw.trim_end_matches('/').split('/').collect();
    for s in &segs {
        if s.is_empty() || *s == "." || *s == ".." {
            return Err(bad("dot segment"));
        }
        if s.ends_with('.') || s.ends_with(' ') {
            return Err(bad("trailing dot or space"));
        }
        if s.chars().any(|c| "<>\"|?*".contains(c)) {
            return Err(bad("reserved character"));
        }
        if RESERVED.is_match(s) {
            return Err(bad("reserved name"));
        }
        if s.eq_ignore_ascii_case(".git") {
            return Err(bad(".git folder"));
        }
    }
    Ok(segs.join("/"))
}

fn cstr(b: &[u8]) -> String {
    let end = b.iter().position(|&x| x == 0).unwrap_or(b.len());
    String::from_utf8_lossy(&b[..end]).to_string()
}

fn octal(b: &[u8]) -> AppResult<usize> {
    if b[0] & 0x80 != 0 {
        return Err(AppError::validation("The archive uses an unsupported size encoding."));
    }
    let t = cstr(b);
    let t = t.trim();
    if t.is_empty() {
        return Ok(0);
    }
    if !t.bytes().all(|c| (b'0'..=b'7').contains(&c)) {
        return Err(AppError::validation("The archive has a corrupt header."));
    }
    usize::from_str_radix(t, 8).map_err(|_| AppError::validation("The archive has a corrupt header."))
}

/// pax records: `"<len> key=value\n"`.
fn pax(data: &[u8]) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let mut i = 0;
    while i < data.len() {
        let Some(sp) = data[i..].iter().position(|&b| b == b' ').map(|p| p + i) else { break };
        let Ok(len) = std::str::from_utf8(&data[i..sp]).unwrap_or("x").parse::<usize>() else { break };
        if len == 0 || i + len > data.len() || sp + 1 > i + len - 1 {
            break;
        }
        let rec = String::from_utf8_lossy(&data[sp + 1..i + len - 1]).to_string();
        if let Some(eq) = rec.find('=') {
            if eq > 0 {
                out.insert(rec[..eq].to_string(), rec[eq + 1..].to_string());
            }
        }
        i += len;
    }
    out
}

pub fn read_tar_gz(gz: &[u8], limits: ArchiveLimits) -> AppResult<Archive> {
    let mut tar = Vec::new();
    let mut dec = flate2::read::GzDecoder::new(gz).take(limits.max_unpacked_bytes as u64 + 1);
    dec.read_to_end(&mut tar).map_err(|_| AppError::validation("The download is not a valid gzip archive."))?;
    if tar.len() > limits.max_unpacked_bytes {
        return Err(AppError::new(ErrorCode::TooLarge, "The archive unpacks to more than the allowed size."));
    }
    let mut a = Archive::default();
    let mut seen = HashSet::new();
    let mut entries = 0;
    let mut long_name: Option<String> = None;
    let mut pax_path: Option<String> = None;
    let mut off = 0;
    while off + 512 <= tar.len() {
        let h = &tar[off..off + 512];
        if h.iter().all(|&x| x == 0) {
            break;
        }
        let size = octal(&h[124..136])?;
        let kind = if h[156] == 0 { b'0' } else { h[156] };
        let start = off + 512;
        if start + size > tar.len() {
            return Err(AppError::validation("The archive is truncated."));
        }
        let data = &tar[start..start + size];
        off = start + size.div_ceil(512) * 512;
        entries += 1;
        if entries > limits.max_entries * 2 {
            return Err(AppError::new(ErrorCode::TooLarge, "The archive has too many entries."));
        }
        match kind {
            b'g' => {
                if let Some(c) = pax(data).get("comment") {
                    if c.len() == 40 && c.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
                        a.commit = Some(c.clone());
                    }
                }
                continue;
            }
            b'x' => {
                let p = pax(data);
                if p.contains_key("linkpath") {
                    return Err(AppError::validation("The archive contains a link, which is not allowed."));
                }
                pax_path = p.get("path").cloned();
                continue;
            }
            b'L' => {
                long_name = Some(cstr(data));
                continue;
            }
            _ => {}
        }
        let prefix = if cstr(&h[257..263]) == "ustar" { cstr(&h[345..500]) } else { String::new() };
        let raw = pax_path.take().or(long_name.take()).unwrap_or_else(|| if prefix.is_empty() { cstr(&h[0..100]) } else { format!("{prefix}/{}", cstr(&h[0..100])) });
        if kind == b'1' || kind == b'2' {
            return Err(AppError::validation("The archive contains a link, which is not allowed."));
        }
        if kind != b'0' && kind != b'5' {
            return Err(AppError::validation("The archive contains an entry type that is not allowed."));
        }
        let full = safe_rel_path(&raw, limits.max_path_chars + 120)?;
        let Some(cut) = full.find('/') else {
            if kind == b'5' {
                continue;
            }
            return Err(AppError::validation("The archive does not have the expected top-level folder."));
        };
        let path = safe_rel_path(&full[cut + 1..], limits.max_path_chars)?;
        if kind == b'5' {
            continue;
        }
        if size > limits.max_file_bytes {
            a.skipped.push(path);
            continue;
        }
        if a.files.len() >= limits.max_entries {
            return Err(AppError::new(ErrorCode::TooLarge, "The archive has too many files."));
        }
        if !seen.insert(path.to_lowercase()) {
            return Err(AppError::validation(format!("The archive has two files that collide on Windows ({path}).")));
        }
        if path == ".gitmodules" {
            a.has_submodules = true;
        }
        a.files.push(ArchiveFile { path, data: data.to_vec() });
    }
    Ok(a)
}

/// Test helper: builds a .tar.gz the way GitHub does (pax global header with the commit, one top-level folder).
#[cfg(test)]
pub(crate) fn make_tar_gz(entries: &[(&str, u8, &[u8])], commit: Option<&str>) -> Vec<u8> {
    use std::io::Write;
    fn header(name: &str, kind: u8, size: usize) -> Vec<u8> {
        let mut h = vec![0u8; 512];
        h[..name.len()].copy_from_slice(name.as_bytes());
        h[100..107].copy_from_slice(b"0000644");
        let s = format!("{size:011o}");
        h[124..135].copy_from_slice(s.as_bytes());
        h[136..147].copy_from_slice(b"00000000000");
        h[156] = kind;
        h[257..263].copy_from_slice(b"ustar\0");
        h[148..156].copy_from_slice(b"        ");
        let sum: u32 = h.iter().map(|&b| b as u32).sum();
        h[148..155].copy_from_slice(format!("{sum:06o}\0").as_bytes());
        h
    }
    let mut tar = vec![];
    let mut push = |name: &str, kind: u8, data: &[u8]| {
        tar.extend(header(name, kind, data.len()));
        tar.extend_from_slice(data);
        let pad = data.len().div_ceil(512) * 512 - data.len();
        tar.extend(std::iter::repeat_n(0, pad));
    };
    if let Some(c) = commit {
        let rec = format!("comment={c}\n");
        let len = rec.len() + 3;
        let rec = format!("{len} {rec}");
        push("pax_global_header", b'g', rec.as_bytes());
    }
    for (n, k, d) in entries {
        push(n, *k, d);
    }
    tar.extend(vec![0u8; 1024]);
    let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    enc.write_all(&tar).unwrap();
    enc.finish().unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_files_and_commit_and_drops_the_top_folder() {
        let c = "a".repeat(40);
        let gz = make_tar_gz(&[("repo-abc/", b'5', b""), ("repo-abc/s/SKILL.md", b'0', b"---\nname: s\n---\n"), ("repo-abc/.gitmodules", b'0', b"x")], Some(&c));
        let a = read_tar_gz(&gz, DEFAULT_LIMITS).unwrap();
        assert_eq!(a.commit.as_deref(), Some(c.as_str()));
        assert_eq!(a.files.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(), ["s/SKILL.md", ".gitmodules"]);
        assert!(a.has_submodules);
    }

    #[test]
    fn refuses_links_traversal_collisions_and_bombs() {
        assert!(read_tar_gz(&make_tar_gz(&[("r/x", b'2', b"")], None), DEFAULT_LIMITS).is_err());
        assert!(read_tar_gz(&make_tar_gz(&[("r/../x", b'0', b"a")], None), DEFAULT_LIMITS).is_err());
        assert!(read_tar_gz(&make_tar_gz(&[("r/.git/config", b'0', b"a")], None), DEFAULT_LIMITS).is_err());
        assert!(read_tar_gz(&make_tar_gz(&[("r/a.md", b'0', b"a"), ("r/A.md", b'0', b"b")], None), DEFAULT_LIMITS).is_err());
        assert!(read_tar_gz(&make_tar_gz(&[("r/fifo", b'6', b"")], None), DEFAULT_LIMITS).is_err());
        assert!(read_tar_gz(&make_tar_gz(&[("top", b'0', b"a")], None), DEFAULT_LIMITS).is_err());
        let big = vec![b'z'; 4096];
        let lim = ArchiveLimits { max_unpacked_bytes: 2048, ..DEFAULT_LIMITS };
        assert_eq!(read_tar_gz(&make_tar_gz(&[("r/big", b'0', &big)], None), lim).unwrap_err().code, ErrorCode::TooLarge);
        let lim = ArchiveLimits { max_file_bytes: 100, ..DEFAULT_LIMITS };
        assert_eq!(read_tar_gz(&make_tar_gz(&[("r/big", b'0', &big)], None), lim).unwrap().skipped, vec!["big"]);
        assert!(read_tar_gz(b"not gzip", DEFAULT_LIMITS).is_err());
    }

    #[test]
    fn safe_paths() {
        for bad in ["", "/a", "a\\b", "C:x", "a/./b", "a/..", "con.txt", "a ", "a/.GIT/x", "a\u{1}"] {
            assert!(safe_rel_path(bad, 240).is_err(), "{bad:?}");
        }
        assert_eq!(safe_rel_path("a/b/", 240).unwrap(), "a/b");
    }
}
