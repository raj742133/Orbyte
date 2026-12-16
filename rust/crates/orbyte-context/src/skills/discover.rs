//! Read-only discovery of the Agent Skills the Claude Code CLI itself loads: `~/.claude/skills`,
//! `<project>/.claude/skills` and installed plugins. No file paths are returned to the renderer.
use crate::clip_chars;
use once_cell::sync::Lazy;
use regex::Regex;
use serde::Serialize;
use std::io::Read;
use std::path::{Path, PathBuf};

const MAX_SKILLS: usize = 400;
const MAX_DEPTH: usize = 7;
const SKIP: [&str; 3] = ["node_modules", ".git", "temp_git_clones"];

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct LocalSkill {
    pub name: String,
    pub description: String,
    pub origin: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plugin: Option<String>,
    /// The SKILL.md behind the row. Never sent to the renderer.
    #[serde(skip)]
    pub file: PathBuf,
}

#[derive(Debug, Clone, Serialize)]
pub struct LocalSkillList {
    pub skills: Vec<LocalSkill>,
    pub truncated: bool,
}

pub struct DiscoverRoots {
    pub claude_home: PathBuf,
    pub project_root: Option<PathBuf>,
}

static FM: Lazy<Regex> = Lazy::new(|| Regex::new(r"^---\r?\n((?s:.*?))\r?\n---").unwrap());
static KV: Lazy<Regex> = Lazy::new(|| Regex::new(r"^(name|description):\s*(.*)$").unwrap());
static BLOCK: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[>|][+-]?$").unwrap());
static CONT: Lazy<Regex> = Lazy::new(|| Regex::new(r"^\s+\S").unwrap());
static VERSION: Lazy<Regex> = Lazy::new(|| Regex::new(r"^v?\d+(\.\d+)*([-+][\w.]+)?$|^[0-9a-f]{12,}$").unwrap());

#[derive(Debug, Default, PartialEq)]
pub struct Front {
    pub name: Option<String>,
    pub description: Option<String>,
}

/// First `name:` / `description:` of a SKILL.md frontmatter. Handles quotes and `>` / `|` block scalars.
pub fn parse_frontmatter(text: &str) -> Front {
    let t = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut out = Front::default();
    let Some(m) = FM.captures(t) else { return out };
    let body = m[1].to_string();
    let lines: Vec<&str> = body.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
    let mut i = 0;
    while i < lines.len() {
        if let Some(kv) = KV.captures(lines[i]) {
            let key = kv[1].to_string();
            let mut val = kv[2].trim().to_string();
            if BLOCK.is_match(&val) {
                let mut parts = vec![];
                while i + 1 < lines.len() && CONT.is_match(lines[i + 1]) {
                    i += 1;
                    parts.push(lines[i].trim());
                }
                val = parts.join(" ");
            }
            let b = val.as_bytes();
            if b.len() >= 2 && (b[0] == b'"' || b[0] == b'\'') && b[b.len() - 1] == b[0] {
                val = val[1..val.len() - 1].to_string();
            }
            let val = val.trim().to_string();
            if !val.is_empty() {
                let slot = if key == "name" { &mut out.name } else { &mut out.description };
                if slot.is_none() {
                    *slot = Some(val);
                }
            }
        }
        i += 1;
    }
    out
}

/// First 4 KB of a regular file (never a link or a folder).
pub fn head(file: &Path) -> Option<String> {
    let st = std::fs::symlink_metadata(file).ok()?;
    if !st.is_file() {
        return None;
    }
    let mut buf = vec![0u8; 4096];
    let n = std::fs::File::open(file).ok()?.read(&mut buf).ok()?;
    Some(String::from_utf8_lossy(&buf[..n]).to_string())
}

/// Plain sub-folders (no links), minus heavy ones.
pub fn dirs(dir: &Path) -> Vec<String> {
    let Ok(rd) = std::fs::read_dir(dir) else { return vec![] };
    let mut out: Vec<String> = rd
        .filter_map(Result::ok)
        .filter(|e| e.file_type().map(|t| t.is_dir() && !t.is_symlink()).unwrap_or(false))
        .map(|e| e.file_name().to_string_lossy().to_string())
        .filter(|n| !SKIP.contains(&n.as_str()))
        .collect();
    out.sort();
    out
}

fn skills_in(base: &Path, origin: &'static str, plugin: Option<&str>) -> Vec<LocalSkill> {
    let mut out = vec![];
    for d in dirs(base) {
        let file = base.join(&d).join("SKILL.md");
        let Some(text) = head(&file) else { continue };
        let fm = parse_frontmatter(&text);
        out.push(LocalSkill {
            name: clip_chars(fm.name.as_deref().unwrap_or(&d), 80),
            description: clip_chars(fm.description.as_deref().unwrap_or(""), 500),
            origin,
            plugin: plugin.map(|p| clip_chars(p, 80)),
            file,
        });
    }
    out
}

fn plugin_skills(root: &Path) -> Vec<LocalSkill> {
    fn walk(dir: &Path, trail: &mut Vec<String>, depth: usize, found: &mut Vec<LocalSkill>) {
        if depth > MAX_DEPTH || found.len() >= MAX_SKILLS {
            return;
        }
        for d in dirs(dir) {
            if d == "skills" {
                let label = trail.iter().rev().find(|t| !VERSION.is_match(t)).cloned().unwrap_or_else(|| "plugin".into());
                found.extend(skills_in(&dir.join(&d), "plugin", Some(&label)));
            } else {
                trail.push(d.clone());
                walk(&dir.join(&d), trail, depth + 1, found);
                trail.pop();
            }
        }
    }
    let mut found = vec![];
    walk(root, &mut vec![], 0, &mut found);
    found
}

pub fn discover_skills(roots: &DiscoverRoots) -> LocalSkillList {
    let mut all = vec![];
    if let Some(p) = &roots.project_root {
        all.extend(skills_in(&p.join(".claude").join("skills"), "project", None));
    }
    all.extend(skills_in(&roots.claude_home.join("skills"), "user", None));
    all.extend(plugin_skills(&roots.claude_home.join("plugins")));
    let mut seen = std::collections::HashSet::new();
    let mut skills: Vec<LocalSkill> = all.into_iter().filter(|s| seen.insert(format!("{}/{}/{}", s.origin, s.plugin.as_deref().unwrap_or(""), s.name))).collect();
    skills.sort_by(|a, b| a.origin.cmp(b.origin).then(a.plugin.as_deref().unwrap_or("").cmp(b.plugin.as_deref().unwrap_or(""))).then(a.name.cmp(&b.name)));
    let truncated = skills.len() > MAX_SKILLS;
    skills.truncate(MAX_SKILLS);
    LocalSkillList { skills, truncated }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn frontmatter_handles_quotes_and_blocks() {
        let f = parse_frontmatter("\u{feff}---\nname: 'pdf'\ndescription: |\n  line one\n  line two\nname: other\n---\nbody");
        assert_eq!(f, Front { name: Some("pdf".into()), description: Some("line one line two".into()) });
        assert_eq!(parse_frontmatter("no frontmatter"), Front::default());
    }

    #[test]
    fn discovers_user_project_and_plugin_skills_once() {
        let home = tempfile::tempdir().unwrap();
        let proj = tempfile::tempdir().unwrap();
        let mk = |p: PathBuf, text: &str| {
            fs::create_dir_all(&p).unwrap();
            fs::write(p.join("SKILL.md"), text).unwrap();
        };
        mk(home.path().join("skills/mine"), "---\nname: mine\ndescription: My skill\n---\n");
        mk(proj.path().join(".claude/skills/proj"), "---\ndescription: Project one\n---\n");
        mk(home.path().join("plugins/cache/mkt/tools/1.0.0/skills/pdf"), "---\nname: pdf\n---\n");
        mk(home.path().join("plugins/cache/mkt/tools/1.1.0/skills/pdf"), "---\nname: pdf\n---\n");
        fs::create_dir_all(home.path().join("skills/empty")).unwrap();
        let l = discover_skills(&DiscoverRoots { claude_home: home.path().into(), project_root: Some(proj.path().into()) });
        let rows: Vec<(String, &str, Option<String>)> = l.skills.iter().map(|s| (s.name.clone(), s.origin, s.plugin.clone())).collect();
        assert_eq!(rows, vec![("pdf".into(), "plugin", Some("tools".into())), ("proj".into(), "project", None), ("mine".into(), "user", None)]);
        let v = serde_json::to_value(&l.skills[1]).unwrap();
        assert_eq!(v, serde_json::json!({ "name": "proj", "description": "Project one", "origin": "project" }), "no paths");
    }
}
