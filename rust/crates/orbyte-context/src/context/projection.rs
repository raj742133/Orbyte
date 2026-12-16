//! OUC-2: pure planning for the managed block in the user's root AGENTS.md and the `@AGENTS.md` line in CLAUDE.md.
//! Nothing here touches disk. Text outside our markers is never changed; anything ambiguous is a conflict.
use crate::{char_len, lf, sha256_hex};
use once_cell::sync::Lazy;
use regex::Regex;

pub const BLOCK_BEGIN: &str = "<!-- orbyte:context:begin v1 -->";
pub const BLOCK_END: &str = "<!-- orbyte:context:end -->";
pub const BLOCK_MAX_CHARS: usize = 8000;
pub const CLAUDE_IMPORT_LINE: &str = "@AGENTS.md";

pub fn block_sha(body: &str) -> String {
    sha256_hex(lf(body).trim())
}

#[derive(Debug, Clone, PartialEq)]
pub enum BlockPlan {
    Ok { mode: &'static str, after: String, body_sha: String },
    Conflict(String),
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Kind {
    Begin,
    End,
}
#[derive(Debug, Clone, Copy)]
struct Marker {
    kind: Kind,
    start: usize,
    end: usize,
}

static FENCE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^(`{3,}|~{3,})").unwrap());

/// Marker lines outside fenced code. Marker-looking text inside a fence is ordinary text.
fn scan(text: &str) -> (Vec<Marker>, bool) {
    let mut markers = vec![];
    let mut stray = false;
    let mut fence: Option<char> = None;
    let mut pos = 0;
    for line in text.split('\n') {
        let raw = line.strip_suffix('\r').unwrap_or(line);
        let t = raw.trim();
        if let Some(f) = FENCE.captures(t) {
            let c = f[1].chars().next().unwrap();
            match fence {
                None => fence = Some(c),
                Some(x) if x == c => fence = None,
                _ => {}
            }
        } else if fence.is_none() {
            if t == BLOCK_BEGIN {
                markers.push(Marker { kind: Kind::Begin, start: pos, end: pos + raw.len() });
            } else if t == BLOCK_END {
                markers.push(Marker { kind: Kind::End, start: pos, end: pos + raw.len() });
            } else if t.contains("orbyte:context:") {
                stray = true;
            }
        }
        pos += line.len() + 1;
    }
    (markers, stray)
}

/// What to write into AGENTS.md so it holds exactly one block with `body`. `last_body_sha` is the hash Orbyte last wrote.
pub fn plan_agents_block(existing: Option<&str>, body: &str, last_body_sha: Option<&str>) -> BlockPlan {
    let text = body.trim();
    if text.is_empty() {
        return BlockPlan::Conflict("There is no approved project memory to project yet.".into());
    }
    if char_len(text) > BLOCK_MAX_CHARS {
        return BlockPlan::Conflict(format!("The block would be {} characters; the limit is {BLOCK_MAX_CHARS}. Shorten the approved memory first.", char_len(text)));
    }
    let body_sha = block_sha(text);
    let Some(existing) = existing else {
        return BlockPlan::Ok { mode: "create", after: format!("{BLOCK_BEGIN}\n{text}\n{BLOCK_END}\n"), body_sha };
    };
    let eol = if existing.contains("\r\n") { "\r\n" } else { "\n" };
    let block = std::iter::once(BLOCK_BEGIN).chain(text.split('\n')).chain(std::iter::once(BLOCK_END)).collect::<Vec<_>>().join(eol);
    let (markers, stray) = scan(existing);
    if markers.is_empty() {
        if stray {
            return BlockPlan::Conflict("AGENTS.md contains an Orbyte marker that is not a complete, exact marker line. Fix it by hand, then try again.".into());
        }
        let sep = if existing.is_empty() {
            String::new()
        } else if existing.ends_with('\n') {
            eol.to_string()
        } else {
            format!("{eol}{eol}")
        };
        return BlockPlan::Ok { mode: "append", after: format!("{existing}{sep}{block}{eol}"), body_sha };
    }
    if markers.len() != 2 || markers[0].kind != Kind::Begin || markers[1].kind != Kind::End || stray {
        return BlockPlan::Conflict("AGENTS.md has duplicated, nested or unbalanced Orbyte markers. Nothing was changed. Fix it by hand, then try again.".into());
    }
    let (b, e) = (markers[0], markers[1]);
    let inner = &existing[b.end..e.start];
    let inner_text = lf(inner);
    if last_body_sha.is_none() || Some(block_sha(inner_text.trim()).as_str()) != last_body_sha {
        return BlockPlan::Conflict("The block in AGENTS.md was edited after Orbyte wrote it (or was not written by this project). Keep your version, or remove the markers and try again. Nothing was changed.".into());
    }
    let after = format!("{}{}{}", &existing[..b.start], block, &existing[e.end..]);
    BlockPlan::Ok { mode: if after == existing { "noop" } else { "replace" }, after, body_sha }
}

#[derive(Debug, Clone, PartialEq)]
pub enum ImportPlan {
    Ok { mode: &'static str, after: Option<String> },
    Conflict(String),
}

/// An existing CLAUDE.md gets one import line; a missing one is never created.
pub fn plan_claude_import(existing: Option<&str>) -> ImportPlan {
    let Some(existing) = existing else { return ImportPlan::Ok { mode: "none", after: None } };
    if lf(existing).split('\n').any(|l| l.trim() == CLAUDE_IMPORT_LINE) {
        return ImportPlan::Ok { mode: "noop", after: Some(existing.to_string()) };
    }
    let eol = if existing.contains("\r\n") { "\r\n" } else { "\n" };
    let sep = if existing.is_empty() || existing.ends_with('\n') { "" } else { eol };
    ImportPlan::Ok { mode: "append", after: Some(format!("{existing}{sep}{CLAUDE_IMPORT_LINE}{eol}")) }
}

/// Removes our block (and only it).
pub fn remove_agents_block(existing: &str, last_body_sha: Option<&str>) -> BlockPlan {
    let (markers, stray) = scan(existing);
    if markers.len() != 2 || markers[0].kind != Kind::Begin || markers[1].kind != Kind::End || stray {
        return BlockPlan::Conflict("No single intact Orbyte block was found.".into());
    }
    let (b, e) = (markers[0], markers[1]);
    let Some(last) = last_body_sha else { return BlockPlan::Conflict("The block was edited after Orbyte wrote it; remove it by hand.".into()) };
    if block_sha(&existing[b.end..e.start]) != last {
        return BlockPlan::Conflict("The block was edited after Orbyte wrote it; remove it by hand.".into());
    }
    let mut end = e.end;
    if existing[end..].starts_with("\r\n") {
        end += 2;
    } else if existing[end..].starts_with('\n') {
        end += 1;
    }
    let mut head = &existing[..b.start];
    if end >= existing.len() {
        if head.ends_with("\r\n\r\n") {
            head = &head[..head.len() - 2];
        } else if head.ends_with("\n\n") {
            head = &head[..head.len() - 1];
        }
    }
    BlockPlan::Ok { mode: "replace", after: format!("{head}{}", &existing[end..]), body_sha: last.to_string() }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ok(p: BlockPlan) -> (&'static str, String, String) {
        match p {
            BlockPlan::Ok { mode, after, body_sha } => (mode, after, body_sha),
            BlockPlan::Conflict(c) => panic!("conflict: {c}"),
        }
    }

    #[test]
    fn creates_appends_and_replaces_only_our_block() {
        let (m, after, sha) = ok(plan_agents_block(None, "Hello", None));
        assert_eq!(m, "create");
        assert_eq!(after, format!("{BLOCK_BEGIN}\nHello\n{BLOCK_END}\n"));
        let (m, after2, _) = ok(plan_agents_block(Some("# Mine\n"), "Hello", None));
        assert_eq!(m, "append");
        assert!(after2.starts_with("# Mine\n\n"));
        let (m, after3, _) = ok(plan_agents_block(Some(&after2), "Bye", Some(&sha)));
        assert_eq!(m, "replace");
        assert!(after3.starts_with("# Mine\n\n") && after3.contains("Bye") && !after3.contains("Hello"));
        let (m, _, _) = ok(plan_agents_block(Some(&after2), "Hello", Some(&sha)));
        assert_eq!(m, "noop");
    }

    #[test]
    fn crlf_files_keep_crlf_and_no_newline_gets_blank_line() {
        let (_, after, _) = ok(plan_agents_block(Some("# A\r\nb"), "x\ny", None));
        assert_eq!(after, format!("# A\r\nb\r\n\r\n{BLOCK_BEGIN}\r\nx\r\ny\r\n{BLOCK_END}\r\n"));
    }

    #[test]
    fn conflicts_on_edited_duplicated_or_stray_markers() {
        let (_, after, sha) = ok(plan_agents_block(Some("# Mine\n"), "Hello", None));
        let edited = after.replace("Hello", "Hacked");
        assert!(matches!(plan_agents_block(Some(&edited), "Hello", Some(&sha)), BlockPlan::Conflict(_)));
        let dup = format!("{after}{after}");
        assert!(matches!(plan_agents_block(Some(&dup), "Hello", Some(&sha)), BlockPlan::Conflict(_)));
        assert!(matches!(plan_agents_block(Some("x <!-- orbyte:context:begin --> y\n"), "Hello", None), BlockPlan::Conflict(_)));
        assert!(matches!(plan_agents_block(Some(&after), "Hello", None), BlockPlan::Conflict(_)));
        assert!(matches!(plan_agents_block(None, "  ", None), BlockPlan::Conflict(_)));
        assert!(matches!(plan_agents_block(None, &"x".repeat(BLOCK_MAX_CHARS + 1), None), BlockPlan::Conflict(_)));
    }

    #[test]
    fn markers_inside_fences_are_text() {
        let existing = format!("```\n{BLOCK_BEGIN}\n```\n");
        let (m, _, _) = ok(plan_agents_block(Some(&existing), "Hello", None));
        assert_eq!(m, "append");
    }

    #[test]
    fn remove_restores_the_original_bytes() {
        for orig in ["# Mine\n", "# Mine", "", "# A\r\nB\r\n"] {
            let (_, after, sha) = ok(plan_agents_block(Some(orig), "Hello", None));
            let (_, back, _) = ok(remove_agents_block(&after, Some(&sha)));
            let want = if orig == "# Mine" { "# Mine\n\n" } else { orig };
            let want = if orig == "# Mine" { want.trim_end_matches('\n').to_string() + "\n" } else { want.to_string() };
            assert_eq!(back, want, "orig {orig:?}");
        }
        assert!(matches!(remove_agents_block("nothing", Some("x")), BlockPlan::Conflict(_)));
    }

    #[test]
    fn claude_import_line() {
        assert_eq!(plan_claude_import(None), ImportPlan::Ok { mode: "none", after: None });
        assert_eq!(plan_claude_import(Some("a\n@AGENTS.md\n")), ImportPlan::Ok { mode: "noop", after: Some("a\n@AGENTS.md\n".into()) });
        assert_eq!(plan_claude_import(Some("a")), ImportPlan::Ok { mode: "append", after: Some("a\n@AGENTS.md\n".into()) });
        assert_eq!(plan_claude_import(Some("a\r\n")), ImportPlan::Ok { mode: "append", after: Some("a\r\n@AGENTS.md\r\n".into()) });
    }
}
