//! Static inspection of an unpacked archive. Reads bytes only: nothing here executes, imports or installs anything.
//! Everything it reports comes from untrusted content, so every string is length-capped and shown as a claim.
use super::archive::{Archive, ArchiveFile};
use crate::{clip_chars, sha256_hex};
use once_cell::sync::Lazy;
use orbyte_core::{AppError, AppResult};
use regex::Regex;
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashSet};

pub const MANIFEST_NAME: &str = ".orbyte-skill.json";
pub const MAX_SKILL_FILES: usize = 500;
pub const MAX_SKILL_BYTES: usize = 10 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct CandFile {
    pub path: String,
    pub sha256: String,
    pub bytes: usize,
    pub data: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct Candidate {
    pub name: String,
    pub path: String,
    pub description: String,
    pub requested_tools: Vec<String>,
    pub scripts: Vec<String>,
    pub hosts: Vec<String>,
    pub files: Vec<CandFile>,
    pub bytes: usize,
    pub checksum: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Other {
    pub kind: &'static str,
    pub path: String,
}

pub struct Inspection {
    pub candidates: Vec<Candidate>,
    pub others: Vec<Other>,
    pub warnings: Vec<String>,
}

/// One checksum for a whole file set, independent of file order.
pub fn tree_checksum<'a>(files: impl IntoIterator<Item = (&'a str, &'a str)>) -> String {
    let mut v: Vec<(&str, &str)> = files.into_iter().collect();
    v.sort_by(|a, b| a.0.cmp(b.0));
    let mut h = Sha256::new();
    for (p, s) in v {
        h.update(format!("{p}\0{s}\n").as_bytes());
    }
    hex::encode(h.finalize())
}

static NAME: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[a-z0-9][a-z0-9._-]{0,62}$").unwrap());
static NON_NAME: Lazy<Regex> = Lazy::new(|| Regex::new(r"[^a-z0-9._-]+").unwrap());
static DOTS: Lazy<Regex> = Lazy::new(|| Regex::new(r"\.{2,}").unwrap());
static EDGES: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[-._]+|[-._]+$").unwrap());
static TAIL: Lazy<Regex> = Lazy::new(|| Regex::new(r"[-._]+$").unwrap());

pub fn slug(raw: &str) -> Option<String> {
    let s = raw.to_lowercase();
    let s = NON_NAME.replace_all(s.trim(), "-");
    let s = DOTS.replace_all(&s, ".");
    let s = EDGES.replace_all(&s, "");
    let s = clip_chars(&s, 63);
    let s = TAIL.replace_all(&s, "").to_string();
    NAME.is_match(&s).then_some(s)
}

fn unquote(v: &str) -> String {
    let t = v.trim();
    let b = t.as_bytes();
    if b.len() >= 2 && (b[0] == b'"' || b[0] == b'\'') && b[b.len() - 1] == b[0] {
        return t[1..t.len() - 1].trim().to_string();
    }
    t.to_string()
}

static FM: Lazy<Regex> = Lazy::new(|| Regex::new(r"^\u{feff}?---\r?\n((?s:.*?))\r?\n---(\r?\n|$)").unwrap());
static KV: Lazy<Regex> = Lazy::new(|| Regex::new(r"^([A-Za-z][\w-]*):\s*(.*)$").unwrap());
static CONT: Lazy<Regex> = Lazy::new(|| Regex::new(r"^\s+\S").unwrap());
static BLOCK: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[>|][+-]?\s*").unwrap());

#[derive(Debug, Default, PartialEq)]
pub struct Front {
    pub name: Option<String>,
    pub description: Option<String>,
    pub tools: Vec<String>,
}

/// The few top-level frontmatter keys we show. Not a YAML parser.
pub fn frontmatter(text: &str) -> Front {
    let mut out = Front::default();
    let Some(m) = FM.captures(text) else { return out };
    let body = m[1].to_string();
    let lines: Vec<&str> = body.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
    let mut i = 0;
    while i < lines.len() {
        let Some(kv) = KV.captures(lines[i]) else {
            i += 1;
            continue;
        };
        let key = kv[1].to_lowercase();
        let mut value = kv[2].to_string();
        let mut list = vec![];
        while i + 1 < lines.len() && CONT.is_match(lines[i + 1]) {
            i += 1;
            let next = lines[i].trim();
            if let Some(x) = next.strip_prefix("- ") {
                list.push(unquote(x));
            } else {
                value.push(' ');
                value.push_str(next);
            }
        }
        let value = unquote(&BLOCK.replace(&value, ""));
        match key.as_str() {
            "name" => out.name = Some(clip_chars(&value, 100)),
            "description" => out.description = Some(clip_chars(&value, 500)),
            "allowed-tools" | "tools" => {
                let v = value.trim_start_matches('[').trim_end_matches(']').to_string();
                let inline: Vec<String> = v.split(',').map(unquote).filter(|s| !s.is_empty()).collect();
                out.tools = list.into_iter().chain(inline).map(|t| clip_chars(&t, 80)).take(50).collect();
            }
            _ => {}
        }
        i += 1;
    }
    out
}

static SCRIPT_EXT: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)\.(sh|bash|zsh|fish|ps1|psm1|bat|cmd|py|js|mjs|cjs|ts|rb|pl|php|lua|exe|dll|so|dylib|jar|wasm|msi|vbs|scr|com)$").unwrap());
const HOOKS: [&str; 7] = ["preinstall", "install", "postinstall", "prepare", "prepublish", "preuninstall", "postuninstall"];
static URL_HOST: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)\b(?:https?|wss?|ftp)://([a-z0-9](?:[a-z0-9.-]{0,252}[a-z0-9])?)").unwrap());

fn is_text(b: &[u8]) -> bool {
    !b[..b.len().min(4096)].contains(&0)
}

fn parse_obj(b: &[u8]) -> Option<serde_json::Map<String, Value>> {
    match serde_json::from_slice::<Value>(b) {
        Ok(Value::Object(m)) => Some(m),
        _ => None,
    }
}

fn scripts_in(files: &[(String, &[u8])]) -> Vec<String> {
    let mut out = vec![];
    for (p, d) in files {
        if SCRIPT_EXT.is_match(p) {
            out.push(p.clone());
        } else if d.starts_with(b"#!") {
            out.push(format!("{p} (shebang)"));
        }
        if p == "package.json" || p.ends_with("/package.json") {
            if let Some(Value::Object(s)) = parse_obj(d).and_then(|m| m.get("scripts").cloned()) {
                for h in HOOKS {
                    if s.contains_key(h) {
                        out.push(format!("{p}: {h} hook"));
                    }
                }
            }
        }
    }
    out.into_iter().map(|s| clip_chars(&s, 300)).take(100).collect()
}

fn hosts_in(files: &[(String, &[u8])]) -> Vec<String> {
    let mut hosts = BTreeSet::new();
    for (_, d) in files {
        if !is_text(d) {
            continue;
        }
        let text = String::from_utf8_lossy(d);
        for m in URL_HOST.captures_iter(&text) {
            hosts.insert(m[1].to_lowercase());
            if hosts.len() >= 50 {
                return hosts.into_iter().collect();
            }
        }
    }
    hosts.into_iter().collect()
}

static PY_SCRIPTS: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?m)^\s*\[project\.scripts\]").unwrap());

fn others(files: &[ArchiveFile]) -> Vec<Other> {
    let mut out = vec![];
    for f in files {
        let base = f.path.rsplit('/').next().unwrap_or("").to_lowercase();
        let path = f.path.clone();
        if base == ".mcp.json" || base == "mcp.json" {
            out.push(Other { kind: "mcp-server", path });
        } else if base.ends_with(".vsix") {
            out.push(Other { kind: "ide-extension", path });
        } else if base == "cookiecutter.json" || base == "template.json" || base == "copier.yml" {
            out.push(Other { kind: "template", path });
        } else if base == "package.json" {
            if let Some(j) = parse_obj(&f.data) {
                if j.get("engines").and_then(Value::as_object).is_some_and(|e| e.contains_key("vscode")) {
                    out.push(Other { kind: "ide-extension", path });
                } else if j.contains_key("bin") {
                    out.push(Other { kind: "cli-tool", path });
                }
            }
        } else if base == "pyproject.toml" && PY_SCRIPTS.is_match(&String::from_utf8_lossy(&f.data)) {
            out.push(Other { kind: "cli-tool", path });
        }
        if out.len() >= 50 {
            break;
        }
    }
    out
}

/// `subdir` (`""` for everything) limits which skills are offered. `repo` is the fallback name for a root-level skill.
pub fn inspect_archive(archive: &Archive, repo: &str, subdir: &str) -> AppResult<Inspection> {
    let mut warnings = vec![];
    let n = archive.skipped.len();
    if n > 0 {
        warnings.push(format!(
            "{n} large file{} (over 2 MB) will not be installed: {}{}.",
            if n == 1 { "" } else { "s" },
            archive.skipped.iter().take(3).cloned().collect::<Vec<_>>().join(", "),
            if n > 3 { ", …" } else { "" }
        ));
    }
    if archive.has_submodules {
        warnings.push("This repository uses git submodules. They are not downloaded and are not part of the install.".into());
    }
    let within = |dir: &str, p: &str| dir.is_empty() || p.starts_with(&format!("{dir}/"));
    let mut candidates: Vec<Candidate> = vec![];
    let mut names = HashSet::new();
    let mut skill_files: Vec<&ArchiveFile> = archive.files.iter().filter(|f| f.path == "SKILL.md" || f.path.ends_with("/SKILL.md")).collect();
    skill_files.sort_by_key(|f| f.path.len());
    for sf in skill_files {
        let dir = if sf.path == "SKILL.md" { String::new() } else { sf.path[..sf.path.len() - "/SKILL.md".len()].to_string() };
        if !subdir.is_empty() && dir != subdir && !within(subdir, &dir) {
            continue;
        }
        if candidates.len() >= 50 {
            warnings.push("More than 50 skills found; only the first 50 are listed.".into());
            break;
        }
        let fm = frontmatter(&String::from_utf8_lossy(&sf.data));
        let fallback = if dir.is_empty() { repo.to_string() } else { dir.rsplit('/').next().unwrap_or("").to_string() };
        let name = slug(fm.name.as_deref().unwrap_or("")).or_else(|| slug(&fallback));
        let Some(name) = name.filter(|n| !names.contains(n)) else {
            let why = match slug(fm.name.as_deref().unwrap_or("")).or_else(|| slug(&fallback)) {
                Some(n) => format!("another skill here is also named \"{n}\""),
                None => "it has no usable name".into(),
            };
            warnings.push(clip_chars(&format!("Skipped the skill in \"{}\": {why}.", if dir.is_empty() { "/" } else { &dir }), 300));
            continue;
        };
        let kept: Vec<(String, &[u8])> = archive
            .files
            .iter()
            .filter(|f| within(&dir, &f.path))
            .map(|f| (if dir.is_empty() { f.path.clone() } else { f.path[dir.len() + 1..].to_string() }, f.data.as_slice()))
            .filter(|(p, _)| p.to_lowercase() != MANIFEST_NAME)
            .collect();
        let bytes: usize = kept.iter().map(|f| f.1.len()).sum();
        if kept.len() > MAX_SKILL_FILES || bytes > MAX_SKILL_BYTES {
            warnings.push(format!("Skipped \"{name}\": it is larger than a skill may be ({} files, {bytes} bytes).", kept.len()));
            continue;
        }
        names.insert(name.clone());
        let files: Vec<CandFile> = kept.iter().map(|(p, d)| CandFile { path: p.clone(), sha256: sha256_hex(d), bytes: d.len(), data: d.to_vec() }).collect();
        let checksum = tree_checksum(files.iter().map(|f| (f.path.as_str(), f.sha256.as_str())));
        candidates.push(Candidate {
            name,
            path: dir,
            description: fm.description.unwrap_or_default(),
            requested_tools: fm.tools,
            scripts: scripts_in(&kept),
            hosts: hosts_in(&kept),
            files,
            bytes,
            checksum,
        });
    }
    if !subdir.is_empty() && !archive.files.iter().any(|f| within(subdir, &f.path)) {
        return Err(AppError::not_found("That folder does not exist in the repository at this revision."));
    }
    warnings.truncate(20);
    Ok(Inspection { candidates, others: others(&archive.files), warnings })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn f(p: &str, d: &str) -> ArchiveFile {
        ArchiveFile { path: p.into(), data: d.as_bytes().to_vec() }
    }

    #[test]
    fn finds_skills_scripts_hosts_and_others() {
        let a = Archive {
            files: vec![
                f("skills/pdf/SKILL.md", "---\nname: PDF Tools\ndescription: >\n  Reads PDFs\n  well\nallowed-tools: [Read, \"Bash\"]\n---\nSee https://Example.com/x"),
                f("skills/pdf/run.sh", "echo"),
                f("skills/pdf/package.json", "{\"scripts\":{\"postinstall\":\"x\"}}"),
                f("skills/pdf/.orbyte-skill.json", "{}"),
                f("skills/other/SKILL.md", "---\nname: pdf-tools\n---\n"),
                f(".mcp.json", "{}"),
                f("tool/package.json", "{\"bin\":\"x\"}"),
            ],
            ..Default::default()
        };
        let i = inspect_archive(&a, "repo", "").unwrap();
        assert_eq!(i.candidates.len(), 1);
        let c = &i.candidates[0];
        assert_eq!(c.name, "pdf-tools");
        assert_eq!(c.path, "skills/pdf");
        assert_eq!(c.description, "Reads PDFs well");
        assert_eq!(c.requested_tools, vec!["Read", "Bash"]);
        assert_eq!(c.scripts, vec!["run.sh", "package.json: postinstall hook"]);
        assert_eq!(c.hosts, vec!["example.com"]);
        assert_eq!(c.files.len(), 3, "the manifest name is never taken from the archive");
        assert!(i.warnings[0].contains("also named \"pdf-tools\""));
        assert_eq!(i.others, vec![Other { kind: "mcp-server", path: ".mcp.json".into() }, Other { kind: "cli-tool", path: "tool/package.json".into() }]);
        assert!(inspect_archive(&a, "repo", "nope").is_err());
        assert_eq!(inspect_archive(&a, "repo", "skills/other").unwrap().candidates[0].path, "skills/other");
    }

    #[test]
    fn slugs_and_checksums() {
        assert_eq!(slug("  My Skill!! "), Some("my-skill".into()));
        assert_eq!(slug("..."), None);
        assert_eq!(tree_checksum([("b", "2"), ("a", "1")]), tree_checksum([("a", "1"), ("b", "2")]));
    }
}
