//! Claude Code sessions of a folder, including ones started outside Orbyte (claude-sessions.ts). Claude Code keeps each
//! as `~/.claude/projects/<folder with every non-alphanumeric character as "-">/<session id>.jsonl`. Only a bounded
//! head and tail of each file is read; nothing is changed. Headless runs are left out. Titles are untrusted text.
use crate::util::take;
use once_cell::sync::Lazy;
use regex::Regex;
use serde::Serialize;
use serde_json::Value;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeSession {
    pub id: String,
    pub title: String,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SessionHit {
    pub id: String,
    pub title: String,
    pub snippet: String,
}

static UUID: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$").unwrap());
static SDK: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^sdk").unwrap());
static WS: Lazy<Regex> = Lazy::new(|| Regex::new(r"\s+").unwrap());
const HEAD: u64 = 256 * 1024;
const TAIL: u64 = 64 * 1024;
const MAX: usize = 60;
const SEARCH_BYTES: u64 = 2 * 1024 * 1024;

pub fn encode_project_dir(root: &str) -> String {
    root.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect()
}

fn slice(file: &Path, size: u64, head: bool) -> std::io::Result<String> {
    let mut f = std::fs::File::open(file)?;
    let total = f.metadata()?.len();
    let len = size.min(total);
    if !head {
        f.seek(SeekFrom::Start(total - len))?;
    }
    let mut buf = vec![0u8; len as usize];
    f.read_exact(&mut buf)?;
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

fn text_of(content: Option<&Value>) -> Vec<String> {
    match content {
        Some(Value::String(s)) => vec![s.clone()],
        Some(Value::Array(a)) => a.iter().filter(|p| p.get("type").and_then(Value::as_str) == Some("text")).filter_map(|p| p.get("text").and_then(Value::as_str).map(str::to_string)).collect(),
        _ => vec![],
    }
}

/// Title and whether it was a headless run, from the JSON lines of a transcript's head and tail.
pub fn describe_transcript(head: &str, tail: &str) -> (Option<String>, bool) {
    let mut title: Option<String> = None;
    let mut first: Option<String> = None;
    let mut first_seen = false;
    let mut headless = false;
    for (text, is_tail) in [(head, false), (tail, true)] {
        for line in text.split('\n') {
            if !line.starts_with('{') {
                continue;
            }
            let Ok(j) = serde_json::from_str::<Value>(line) else { continue };
            let ty = j.get("type").and_then(Value::as_str);
            if let (Some("custom-title"), Some(t)) = (ty, j.get("customTitle").and_then(Value::as_str)) {
                title = Some(t.into());
            } else if let (Some("summary"), Some(s), true) = (ty, j.get("summary").and_then(Value::as_str), title.is_none()) {
                title = Some(s.into());
            } else if !is_tail && ty == Some("user") && !first_seen {
                if j.get("entrypoint").and_then(Value::as_str).map(|e| SDK.is_match(e)).unwrap_or(false) {
                    headless = true;
                }
                let content = j.get("message").and_then(|m| m.get("content"));
                let t = match content {
                    Some(Value::String(s)) => Some(s.clone()),
                    other => text_of(other).into_iter().next(),
                };
                if let Some(t) = t.filter(|t| !t.is_empty() && !t.trim_start().starts_with('<')) {
                    first = Some(t);
                    first_seen = true;
                }
            }
        }
    }
    let t = WS.replace_all(&title.or(first).unwrap_or_default(), " ").trim().to_string();
    (if t.is_empty() { None } else { Some(take(&t, 100)) }, headless)
}

pub fn list_claude_sessions(claude_home: &Path, root: &str) -> Vec<ClaudeSession> {
    let dir = claude_home.join("projects").join(encode_project_dir(root));
    let Ok(rd) = std::fs::read_dir(&dir) else { return vec![] };
    let mut files: Vec<(String, std::fs::Metadata)> = rd
        .flatten()
        .filter_map(|e| {
            let n = e.file_name().to_string_lossy().into_owned();
            let id = n.strip_suffix(".jsonl")?.to_string();
            if !UUID.is_match(&id) {
                return None;
            }
            let m = e.metadata().ok().filter(|m| m.is_file())?;
            Some((id, m))
        })
        .collect();
    let mtime = |m: &std::fs::Metadata| m.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as i64).unwrap_or(0);
    files.sort_by_key(|(_, m)| std::cmp::Reverse(mtime(m)));
    let mut out = vec![];
    for (id, m) in files.into_iter().take(MAX) {
        let file = dir.join(format!("{id}.jsonl"));
        let Ok(head) = slice(&file, HEAD, true) else { continue };
        let tail = if m.len() > HEAD { slice(&file, TAIL, false).unwrap_or_default() } else { String::new() };
        let (title, headless) = describe_transcript(&head, &tail);
        if headless {
            continue;
        }
        out.push(ClaudeSession { id, title: title.unwrap_or_else(|| "Untitled session".into()), updated_at: mtime(&m) });
    }
    out
}

/// First match per session in this folder's Claude Code sessions.
pub fn search_claude_sessions(claude_home: &Path, root: &str, query: &str) -> Vec<SessionHit> {
    let q = query.to_lowercase();
    if q.chars().count() < 2 {
        return vec![];
    }
    let dir = claude_home.join("projects").join(encode_project_dir(root));
    let mut out = vec![];
    for s in list_claude_sessions(claude_home, root) {
        let Ok(text) = slice(&dir.join(format!("{}.jsonl", s.id)), SEARCH_BYTES, true) else { continue };
        if !text.to_lowercase().contains(&q) {
            continue;
        }
        for line in text.split('\n') {
            if !line.starts_with('{') || !line.to_lowercase().contains(&q) {
                continue;
            }
            let Ok(j) = serde_json::from_str::<Value>(line) else { continue };
            if !matches!(j.get("type").and_then(Value::as_str), Some("user" | "assistant")) {
                continue;
            }
            let Some(hit) = text_of(j.get("message").and_then(|m| m.get("content"))).into_iter().find(|p| p.to_lowercase().contains(&q)) else { continue };
            out.push(SessionHit { id: s.id.clone(), title: s.title.clone(), snippet: snippet(&hit, &q) });
            break;
        }
        if out.len() >= 10 {
            break;
        }
    }
    out
}

/// `…` + 40 characters before the (lower-cased) match, the match and 60 after, whitespace squashed.
pub fn snippet(text: &str, q_lower: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let lower: Vec<char> = text.to_lowercase().chars().collect();
    let q: Vec<char> = q_lower.chars().collect();
    let at = (0..lower.len().saturating_sub(q.len() - 1)).find(|&i| lower[i..].starts_with(&q)).unwrap_or(0).min(chars.len());
    let from = at.saturating_sub(40);
    let to = (at + q.len() + 60).min(chars.len());
    let s: String = chars[from..to].iter().collect();
    WS.replace_all(&format!("{}{s}", if from > 0 { "…" } else { "" }), " ").into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_and_searches_sessions() {
        let home = tempfile::tempdir().unwrap();
        let root = r"C:\Work\my app";
        assert_eq!(encode_project_dir(root), "C--Work-my-app");
        let dir = home.path().join("projects").join(encode_project_dir(root));
        std::fs::create_dir_all(&dir).unwrap();
        let a = "11111111-1111-4111-8111-111111111111";
        let b = "22222222-2222-4222-8222-222222222222";
        std::fs::write(dir.join(format!("{a}.jsonl")), "{\"type\":\"user\",\"message\":{\"content\":\"Fix the login bug please\"}}\n{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"The login handler was wrong\"}]}}\n").unwrap();
        std::fs::write(dir.join(format!("{b}.jsonl")), "{\"type\":\"user\",\"entrypoint\":\"sdk-cli\",\"message\":{\"content\":\"headless\"}}\n").unwrap();
        std::fs::write(dir.join("not-a-session.jsonl"), "{}").unwrap();
        let list = list_claude_sessions(home.path(), root);
        assert_eq!(list.len(), 1);
        assert_eq!((list[0].id.as_str(), list[0].title.as_str()), (a, "Fix the login bug please"));
        let hits = search_claude_sessions(home.path(), root, "HANDLER");
        assert_eq!(hits[0].snippet, "The login handler was wrong");
        assert!(search_claude_sessions(home.path(), root, "x").is_empty());
        assert!(list_claude_sessions(home.path(), "C:\\nowhere").is_empty());
        let (t, _) = describe_transcript("{\"type\":\"summary\",\"summary\":\"S\"}\n{\"type\":\"custom-title\",\"customTitle\":\"Mine\"}", "");
        assert_eq!(t.as_deref(), Some("Mine"));
        assert_eq!(snippet(&format!("{}needle tail", "a".repeat(50)), "needle"), format!("…{}needle tail", "a".repeat(40)));
    }
}
