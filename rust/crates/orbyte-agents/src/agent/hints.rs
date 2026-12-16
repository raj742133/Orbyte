//! Fixed prompt hints selected by untrusted prompt text (agent/diagram-hint.ts, agent/tool-hint.ts), plus the
//! `[[open:...]]` and `[[point:...]]` reply markers (agent/open-file.ts, agent/point-at.ts). Pure, no I/O except
//! `open_file_for_agent`, which reads through the workspace policy.
use crate::util::{now_ms, take};
use crate::ws::Workspace;
use once_cell::sync::Lazy;
use regex::Regex;
use serde::Serialize;
use serde_json::{json, Value};

// ---- diagram-hint.ts ----------------------------------------------------------------------------------------------

pub static DIAGRAM_REQUEST: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)\b(diagram|flow ?chart|whiteboard|mind ?map|wire ?frame|sketch|architecture (?:drawing|chart|map)|sequence chart|er diagram|excalidraw)\b").unwrap()
});
pub const DIAGRAM_NAME: &str = "Excalidraw diagrams";
pub static ABOUT_PROJECT: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)\b(project|codebase|code base|repo|repository|my app|our app|application|architecture|modules?|components?|services?|data ?flow|folders?|entire|whole)\b").unwrap()
});

const EXPLORE: &str = "This diagram is about the user’s own project, so do not draw from the prompt alone or from memory. First explore the real code with your Read, Glob and Grep tools: list the top-level folders, read the package manifest, the entry points, and the main modules of each part, and follow the imports to see what really talks to what. Draw only the components and connections you actually found, named as they are in the code (folders, modules, processes, files). Group related parts in labelled boxes, show the direction of each dependency or message with an arrow, and keep it to roughly 8-25 boxes: summarise small files into their folder. If something is a guess, say so in the reply instead of drawing it as fact.";

pub const EXCALIDRAW_HINT: &str = "The user asked for a diagram. Orbyte has an Excalidraw drawing board built in: draw it as an Excalidraw file, not as Mermaid, ASCII art or an image.
Write one file with the extension .excalidraw inside the project folder (for example docs/<topic>.excalidraw). Orbyte opens it on the board, where the user can edit it with every Excalidraw tool.
File format: JSON {\"type\":\"excalidraw\",\"version\":2,\"source\":\"orbyte\",\"elements\":[...],\"appState\":{\"viewBackgroundColor\":\"#ffffff\"},\"files\":{}}.
Each element needs: id, type (rectangle, ellipse, diamond, text, arrow, line), x, y, width, height, angle 0, strokeColor, backgroundColor, fillStyle \"solid\", strokeWidth 2, strokeStyle \"solid\", roughness 1, opacity 100, groupIds [], frameId null, roundness null, seed, version 1, versionNonce, isDeleted false, boundElements null, updated 1, link null, locked false.
Text elements also need: text, originalText, fontSize 20, fontFamily 5, textAlign, verticalAlign, containerId null, autoResize true, lineHeight 1.25. To label a shape, add a text element whose containerId is the shape id and list it in the shape boundElements as {\"id\":\"<text id>\",\"type\":\"text\"}.
Arrows need points (relative to x,y, starting [0,0]), startBinding and endBinding ({\"elementId\",\"focus\":0,\"gap\":4} or null) and endArrowhead \"arrow\"; list each bound arrow in boundElements of the shapes it joins. Lay shapes out on a grid with at least 60px between them so arrows stay readable.";

/// Context lines for a prompt that asks for a diagram; none otherwise.
pub fn diagram_context(prompt: &str) -> (Vec<String>, Vec<String>) {
    if !DIAGRAM_REQUEST.is_match(prompt) {
        return (vec![], vec![]);
    }
    let lines = if ABOUT_PROJECT.is_match(prompt) { vec![EXCALIDRAW_HINT.to_string(), EXPLORE.to_string()] } else { vec![EXCALIDRAW_HINT.to_string()] };
    (lines, vec![DIAGRAM_NAME.to_string()])
}

// ---- point-at.ts --------------------------------------------------------------------------------------------------

/// Every UI element an answer or an agent can point at (shared/schemas/point.ts `POINT_TARGETS`, in order).
pub const POINT_TARGET_IDS: [&str; 19] = [
    "board-tab", "browser-tab", "notes-tab", "code-tab", "changes-tab", "source-control", "terminal-button", "assistant", "skills-tab", "missions-tab", "help-tab", "more-views",
    "settings-button", "layout-toggle", "status-line", "sidebar", "composer", "menu-bar", "project-tabs",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PointArgs {
    pub target: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

pub const MAX_POINT_MARKERS: usize = 1;
static POINT_MARKER: Lazy<Regex> = Lazy::new(|| Regex::new(r"\[\[point:([a-z0-9-]{1,40})(?:\|([^\]\n]{0,120}))?\]\]").unwrap());

/// Rebuilds a message from lines, dropping lines that held only markers (shared by both marker kinds).
fn strip_lines(message: &str, mut on_line: impl FnMut(&str) -> String) -> String {
    let mut kept: Vec<String> = vec![];
    for line in message.split('\n') {
        let stripped = on_line(line);
        if stripped == line {
            kept.push(line.to_string());
        } else if !stripped.trim().is_empty() {
            kept.push(stripped.trim_end_matches([' ', '\t']).to_string());
        }
    }
    let joined = kept.join("\n");
    static MANY_NL: Lazy<Regex> = Lazy::new(|| Regex::new(r"\n{3,}").unwrap());
    MANY_NL.replace_all(&joined, "\n\n").trim_end().to_string()
}

/// Takes `[[point:id|label]]` markers out of a reply; unknown ids are dropped silently.
pub fn extract_point_markers(message: &str) -> (String, Vec<PointArgs>) {
    let mut points = vec![];
    if !message.contains("[[point:") {
        return (message.to_string(), points);
    }
    let msg = strip_lines(message, |line| {
        POINT_MARKER
            .replace_all(line, |c: &regex::Captures| {
                let target = c.get(1).map(|m| m.as_str()).unwrap_or("");
                let label = c.get(2).map(|m| m.as_str().trim()).filter(|l| !l.is_empty()).map(|l| take(l, 80));
                if POINT_TARGET_IDS.contains(&target) && points.len() < MAX_POINT_MARKERS {
                    points.push(PointArgs { target: target.to_string(), label });
                }
                String::new()
            })
            .into_owned()
    });
    (msg, points)
}

const UI_WORDS: &str = r"(?:board|browser|notes|to-?dos?|terminal|settings|skills|missions|help|sidebar|status ?line|changes tab|source control|git tab|layout switch|composer|menu)s?";
const UI_OPEN_WORDS: &str = r"(?:board|browser|notes|to-?dos?|terminal|settings|skills|missions|help|sidebar|status ?line|source control)";
/// Questions about where something is in Orbyte itself.
pub static UI_LOCATE_REQUEST: Lazy<Regex> = Lazy::new(|| {
    Regex::new(&format!(
        r"(?i)\b(?:where(?:'s| is| are| do i find| can i find)\s+(?:the\s+|my\s+)?{UI_WORDS}\b|point (?:at|to)\s+(?:the\s+|my\s+)?{UI_WORDS}\b|which (?:button|tab|panel|pane)\b|how do i (?:open|find|get to) (?:the\s+|my\s+)?{UI_OPEN_WORDS}\b|in orbyte\b.{{0,40}}\bwhere\b)"
    ))
    .unwrap()
});

pub fn point_marker_hint() -> String {
    format!("When your answer tells the user where something is in Orbyte's own window, add one line: [[point:<id>]] or [[point:<id>|short label]], with <id> one of: {}. Orbyte removes the line and draws a ring around that part of its window for a few seconds.", POINT_TARGET_IDS.join(", "))
}

// ---- open-file.ts -------------------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenRef {
    pub path: String,
    pub start_line: Option<u32>,
    pub end_line: Option<u32>,
}

pub const MAX_OPEN_MARKERS: usize = 3;
static OPEN_MARKER: Lazy<Regex> = Lazy::new(|| Regex::new(r"\[\[open:([^\]\s#]{1,1024})(?:#L(\d{1,7})(?:-L?(\d{1,7}))?)?\]\]").unwrap());

/// Takes `[[open:path#L10-20]]` markers out of a reply. The refs are still unvalidated: pass each to `open_file_for_agent`.
pub fn extract_open_markers(message: &str) -> (String, Vec<OpenRef>) {
    let mut refs = vec![];
    if !message.contains("[[open:") {
        return (message.to_string(), refs);
    }
    let msg = strip_lines(message, |line| {
        OPEN_MARKER
            .replace_all(line, |c: &regex::Captures| {
                if refs.len() < MAX_OPEN_MARKERS {
                    let s = c.get(2).and_then(|m| m.as_str().parse().ok());
                    let e = c.get(3).and_then(|m| m.as_str().parse().ok());
                    refs.push(OpenRef { path: c[1].to_string(), start_line: s, end_line: if s.is_some() { e } else { None } });
                }
                String::new()
            })
            .into_owned()
    });
    (msg, refs)
}

/// Code-location questions ("where is the toolbar code", "which file").
pub static CODE_LOCATE_REQUEST: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)\b(where(?:'s| is| are| does| do)?\b.{0,60}\b(code|defined|implemented|declared|handled|rendered|function|component|class|file|logic)|which file|show me (?:the )?(code|function|file|component|class)|open (?:the )?file|point (?:me )?(?:to|at)|highlight)\b").unwrap()
});

pub const OPEN_MARKER_HINT: &str = "When your answer points at specific code in this project (where something is, or what you changed), add one line per place, at most 3, in your message: [[open:relative/path#L<start>-<end>]] (for example [[open:src/app.ts#L10-24]]). Orbyte removes these lines and opens the file in its Code tab with those lines highlighted. Use real project-relative paths and line numbers you have read; never absolute paths or \"..\".";

/// Validates an open request against the real file, then builds one `editor:highlight` payload (open-only without lines).
/// Returns `(ok, text, event)`; the event is `None` when nothing should be sent.
pub fn open_file_for_agent(ws: &Workspace, project_id: &str, r: &OpenRef, label: Option<&str>) -> (bool, String, Option<Value>) {
    if !crate::validate::is_rel_path(&r.path) {
        return (false, "Invalid arguments: Use a path inside the project.".into(), None);
    }
    if r.end_line.is_some() && r.start_line.map(|s| r.end_line.unwrap() < s).unwrap_or(true) {
        return (false, "Invalid arguments: endLine needs startLine and must be at or after it".into(), None);
    }
    if r.start_line == Some(0) || r.start_line.map(|s| s > 1_000_000).unwrap_or(false) {
        return (false, "Invalid arguments: startLine out of range".into(), None);
    }
    let path = r.path.replace('\\', "/");
    let lines = match ws.read(&path) {
        Ok(f) => f.content.split('\n').count(),
        Err(e) => return (false, format!("Cannot open {path}: {}", take(&e.message, 200)), None),
    };
    let Some(start) = r.start_line else {
        let ev = json!({ "projectId": project_id, "path": path, "ranges": [], "clear": false, "open": true, "at": now_ms() });
        return (true, format!("Opened {path} in the editor for the user."), Some(ev));
    };
    if start as usize > lines {
        return (false, format!("{path} has {lines} lines; line {start} is past the end."), None);
    }
    let end = (r.end_line.unwrap_or(start) as usize).min(lines);
    let mut range = json!({ "startLine": start, "endLine": end });
    if let Some(l) = label {
        range["label"] = json!(l);
    }
    let ev = json!({ "projectId": project_id, "path": path, "ranges": [range], "clear": false, "at": now_ms() });
    (true, format!("Opened {path} at lines {start}-{end} (highlighted) for the user."), Some(ev))
}

// ---- tool-hint.ts -------------------------------------------------------------------------------------------------

pub static TODO_REQUEST: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)\b(to-?dos?|todo ?list|to-do ?list)\b").unwrap());
pub static BOARD_REQUEST: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)\b(board|whiteboard|excalidraw|draw(?:ing)?|diagram|flow ?chart)\b").unwrap());

/// True when the request would use one of Orbyte's board or to-do MCP tools on Claude Code.
pub fn needs_orbyte_tools(prompt: &str) -> bool {
    if UI_LOCATE_REQUEST.is_match(prompt) {
        return false;
    }
    TODO_REQUEST.is_match(prompt) || BOARD_REQUEST.is_match(prompt)
}

const TODO_LINES: &str = "The user's to-do list is the file TODO.md in the project root (the To-dos panel shows it): one \"- [ ] item\" line per open to-do, \"- [x] item\" when done. To add, tick or change a to-do, propose a patch to TODO.md (create it with an empty \"search\" if it does not exist).";
const BOARD_LINES: &str = "The board is the Draw tab: it shows the .excalidraw files in the drawings/ folder. To draw on it, propose a patch that creates or changes drawings/<name>.excalidraw.";

/// Extra instructions for Antigravity: do the to-do or board change as a patch (same files the panels read).
pub fn antigravity_tool_lines(prompt: &str) -> String {
    let mut out: Vec<String> = vec![];
    let ui = UI_LOCATE_REQUEST.is_match(prompt);
    if TODO_REQUEST.is_match(prompt) && !ui {
        out.push(TODO_LINES.into());
    }
    if BOARD_REQUEST.is_match(prompt) && !ui {
        out.push(BOARD_LINES.into());
        if !DIAGRAM_REQUEST.is_match(prompt) {
            out.push(EXCALIDRAW_HINT.into());
        }
    }
    if CODE_LOCATE_REQUEST.is_match(prompt) {
        out.push(OPEN_MARKER_HINT.into());
    }
    if ui {
        out.push(point_marker_hint());
    }
    if out.is_empty() {
        String::new()
    } else {
        format!("\n{}", out.join("\n"))
    }
}

pub const ANTIGRAVITY_TOOL_NOTE: &str = "Note: Board and to-do tools work with Claude Code. On Antigravity this comes as a change for you to approve; switch this chat to Claude Code to let the agent use them directly.";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn diagram_context_rules() {
        assert_eq!(diagram_context("fix the bug"), (vec![], vec![]));
        let (l, n) = diagram_context("draw a flowchart of the login");
        assert_eq!(l.len(), 1);
        assert_eq!(n, vec![DIAGRAM_NAME.to_string()]);
        assert_eq!(diagram_context("make an architecture diagram of my project").0.len(), 2);
    }

    #[test]
    fn open_markers() {
        let (m, refs) = extract_open_markers("The toolbar is in EditorPane.\n[[open:src/EditorPane.tsx#L10-20]]\n[[open:../../etc/passwd]]");
        assert_eq!(m, "The toolbar is in EditorPane.");
        assert_eq!(refs, vec![OpenRef { path: "src/EditorPane.tsx".into(), start_line: Some(10), end_line: Some(20) }, OpenRef { path: "../../etc/passwd".into(), start_line: None, end_line: None }]);
        let (m, refs) = extract_open_markers("See [[open:a.ts#L5]] here");
        assert_eq!(m, "See  here");
        assert_eq!(refs[0].start_line, Some(5));
        let (_, refs) = extract_open_markers("[[open:a]] [[open:b]] [[open:c]] [[open:d]]");
        assert_eq!(refs.len(), 3);
        assert_eq!(extract_open_markers("no markers").0, "no markers");
    }

    #[test]
    fn open_file_validates_against_the_file() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join("a.ts"), "1\n2\n3").unwrap();
        let ws = Workspace::open(d.path()).unwrap();
        let r = |p: &str, s: Option<u32>, e: Option<u32>| OpenRef { path: p.into(), start_line: s, end_line: e };
        let (ok, _, ev) = open_file_for_agent(&ws, "p1", &r("a.ts", Some(2), Some(9)), None);
        assert!(ok);
        assert_eq!(ev.unwrap()["ranges"][0]["endLine"], 3);
        let (ok, text, _) = open_file_for_agent(&ws, "p1", &r("a.ts", Some(7), None), None);
        assert!(!ok && text.contains("past the end"));
        assert!(!open_file_for_agent(&ws, "p1", &r("../x", None, None), None).0);
        assert!(!open_file_for_agent(&ws, "p1", &r("missing.ts", None, None), None).0);
        let (ok, _, ev) = open_file_for_agent(&ws, "p1", &r("a.ts", None, None), None);
        assert!(ok && ev.unwrap()["open"] == true);
    }

    #[test]
    fn point_markers() {
        let (m, p) = extract_point_markers("The Board is the tab at the top right.\n[[point:board-tab|Open boards here]]\n[[point:not-a-target]] [[point:settings-button]]");
        assert_eq!(m, "The Board is the tab at the top right.");
        assert_eq!(p, vec![PointArgs { target: "board-tab".into(), label: Some("Open boards here".into()) }]);
    }

    #[test]
    fn tool_lines() {
        assert!(needs_orbyte_tools("add 'x' to my to-do"));
        assert!(!needs_orbyte_tools("where is the board?"));
        assert!(antigravity_tool_lines("add x to my todo list").contains("TODO.md in the project root"));
        assert!(antigravity_tool_lines("where is the code of the toolbar").contains("[[open:relative/path#L<start>-<end>]]"));
        assert!(antigravity_tool_lines("where is the board in orbyte?").contains("board-tab"));
        assert_eq!(antigravity_tool_lines("fix the dashboard keyboard handler"), "");
        assert!(antigravity_tool_lines("put it on the board").contains("Excalidraw file"));
    }
}
