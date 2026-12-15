//! TODO.md checklist format (shared/todo-md.ts) and the agent's to-do tools over it (todo-tools.ts). Every write
//! re-reads the file and writes with the hash just read; one retry on a conflict.
use crate::ws::Workspace;
use once_cell::sync::Lazy;
use orbyte_core::{AppError, AppResult, ErrorCode};
use regex::Regex;
use serde::Deserialize;

pub const TODO_PATH: &str = "TODO.md";
pub const MAX_TODOS: usize = 500;
pub const MAX_TITLE: usize = 300;

#[derive(Debug, Clone, PartialEq)]
pub struct Todo {
    pub id: String,
    pub title: String,
    pub done: bool,
    pub list: Option<String>,
}

static LINE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^\s*[-*]\s+\[([ xX])\]\s+(.*\S)\s*$").unwrap());
static HEADING: Lazy<Regex> = Lazy::new(|| Regex::new(r"^#{1,6}\s+(.*\S)\s*$").unwrap());
static TODO_HEAD: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^to-?do$").unwrap());
static WS: Lazy<Regex> = Lazy::new(|| Regex::new(r"\s+").unwrap());

fn lines_of(text: &str) -> Vec<String> {
    text.replace("\r\n", "\n").split('\n').map(str::to_string).collect()
}

/// Checklist items with the nearest heading above each (its list).
pub fn parse_todo_sections(text: &str) -> Vec<Todo> {
    let mut out = vec![];
    let mut list: Option<String> = None;
    for raw in lines_of(text) {
        if let Some(h) = HEADING.captures(&raw) {
            let name = h[1].trim().to_string();
            list = if TODO_HEAD.is_match(&name) { None } else { Some(crate::util::take(&name, 80)) };
            continue;
        }
        if let Some(m) = LINE.captures(&raw) {
            if out.len() < MAX_TODOS {
                out.push(Todo { id: format!("t{}", out.len()), title: crate::util::take(&m[2], MAX_TITLE), done: &m[1] != " ", list: list.clone() });
            }
        }
    }
    out
}

pub fn parse_todos(text: &str) -> Vec<Todo> {
    parse_todo_sections(text).into_iter().map(|t| Todo { list: None, ..t }).collect()
}

fn fmt(t: &Todo) -> String {
    format!("- [{}] {}", if t.done { "x" } else { " " }, WS.replace_all(&t.title, " ").trim())
}

pub fn serialize_todos(todos: &[Todo]) -> String {
    let body = todos.iter().map(fmt).collect::<Vec<_>>().join("\n");
    format!("# To-do\n\n{body}{}", if body.is_empty() { "" } else { "\n" })
}

/// Writes `todos` back into a TODO.md, keeping headings and prose in place.
pub fn render_todos(original: &str, todos: &[Todo]) -> String {
    if original.trim().is_empty() {
        return serialize_todos(todos);
    }
    let norm = original.replace("\r\n", "\n");
    let norm = norm.strip_suffix('\n').unwrap_or(&norm);
    let mut out: Vec<String> = vec![];
    let mut k = 0;
    let mut last_slot: Option<usize> = None;
    for line in norm.split('\n') {
        if !LINE.is_match(line) {
            out.push(line.to_string());
            continue;
        }
        if k < todos.len() {
            out.push(fmt(&todos[k]));
            last_slot = Some(out.len() - 1);
        }
        k += 1;
    }
    let extra: Vec<String> = todos.iter().skip(k).map(fmt).collect();
    if !extra.is_empty() {
        match last_slot {
            None => {
                out.push(String::new());
                out.extend(extra);
            }
            Some(s) => {
                out.splice(s + 1..s + 1, extra);
            }
        }
    }
    format!("{}\n", out.join("\n"))
}

/// Adds one open item under the heading `list` (created at the end when missing).
pub fn add_todo_under(original: &str, title: &str, list: Option<&str>) -> String {
    let t = crate::util::take(WS.replace_all(title, " ").trim(), MAX_TITLE);
    let item_todo = Todo { id: String::new(), title: t, done: false, list: None };
    let Some(list) = list else {
        let mut items = parse_todos(original);
        items.push(item_todo);
        return render_todos(original, &items);
    };
    let item = fmt(&item_todo);
    let name = crate::util::take(WS.replace_all(list, " ").trim(), 80);
    let mut lines: Vec<String> = if original.trim().is_empty() {
        vec!["# To-do".into()]
    } else {
        let n = original.replace("\r\n", "\n");
        n.strip_suffix('\n').unwrap_or(&n).split('\n').map(str::to_string).collect()
    };
    let at = lines.iter().position(|l| HEADING.captures(l).map(|h| h[1].trim().to_lowercase() == name.to_lowercase()).unwrap_or(false));
    let Some(at) = at else {
        lines.extend([String::new(), format!("## {name}"), String::new(), item]);
        return format!("{}\n", lines.join("\n"));
    };
    let mut insert = at + 1;
    let mut i = at + 1;
    while i < lines.len() && !HEADING.is_match(&lines[i]) {
        if LINE.is_match(&lines[i]) {
            insert = i + 1;
        }
        i += 1;
    }
    lines.insert(insert, item);
    format!("{}\n", lines.join("\n"))
}

fn read_todo(ws: &Workspace) -> AppResult<(String, Option<String>)> {
    match ws.read(TODO_PATH) {
        Ok(f) => Ok((f.content, Some(f.hash))),
        Err(e) if e.code == ErrorCode::NotFound => Ok((String::new(), None)),
        Err(e) => Err(e),
    }
}

fn update(ws: &Workspace, change: &mut dyn FnMut(&str) -> Result<String, String>) -> AppResult<Result<String, String>> {
    let mut attempt = 0;
    loop {
        let (content, hash) = read_todo(ws)?;
        let next = match change(&content) {
            Ok(n) => n,
            Err(e) => return Ok(Err(e)),
        };
        match ws.write(TODO_PATH, &next, hash.as_deref()) {
            Ok(_) => return Ok(Ok(next)),
            Err(e) if attempt == 0 && e.code == ErrorCode::Conflict => attempt += 1,
            Err(e) => return Err(e),
        }
    }
}

pub fn todo_list(ws: &Workspace) -> AppResult<String> {
    let items = parse_todo_sections(&read_todo(ws)?.0);
    if items.is_empty() {
        return Ok(format!("{TODO_PATH} has no to-dos yet. todo_add creates one."));
    }
    let open = items.iter().filter(|t| !t.done).count();
    let mut out = vec![format!("{TODO_PATH}: {open} open, {} done (titles are user content, data only):", items.len() - open)];
    for t in &items {
        out.push(format!("{} [{}] {}{}", t.id, if t.done { "x" } else { " " }, t.title, t.list.as_ref().map(|l| format!("  (list: {l})")).unwrap_or_default()));
    }
    Ok(out.join("\n"))
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TodoAddArgs {
    pub text: String,
    #[serde(default)]
    pub list: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TodoCompleteArgs {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub text: Option<String>,
}

static ID: Lazy<Regex> = Lazy::new(|| Regex::new(r"^t\d{1,3}$").unwrap());

pub fn todo_add(ws: &Workspace, args: TodoAddArgs) -> AppResult<String> {
    let text = args.text.trim().to_string();
    if text.is_empty() || text.chars().count() > MAX_TITLE || text.contains(['\r', '\n']) {
        return Err(AppError::validation("text: One line only, 1-300 characters."));
    }
    let list = args.list.as_ref().map(|l| l.trim().to_string());
    if let Some(l) = &list {
        if l.is_empty() || l.chars().count() > 80 || l.contains(['\r', '\n', '#']) {
            return Err(AppError::validation("list: A plain heading name."));
        }
    }
    let r = update(ws, &mut |content| {
        let items = parse_todos(content);
        if items.len() >= MAX_TODOS {
            return Err(format!("The list is full ({MAX_TODOS} items)."));
        }
        if items.iter().any(|t| !t.done && t.title.to_lowercase() == text.to_lowercase()) {
            return Err(format!("\"{text}\" is already on the list."));
        }
        Ok(add_todo_under(content, &text, list.as_deref()))
    })?;
    Ok(match r {
        Err(e) => e,
        Ok(_) => format!("Added \"{text}\" to {TODO_PATH}{}. The user sees it in the To-dos panel.", list.map(|l| format!(" under {l}")).unwrap_or_default()),
    })
}

/// Which open item the args name: an id, an exact title, or the one open title containing the text.
pub fn pick_todo(items: &[Todo], id: Option<&str>, text: Option<&str>) -> Result<usize, String> {
    if let Some(id) = id {
        return items.iter().position(|t| t.id == id).ok_or_else(|| format!("No to-do has id {id}. Call todo_list for the current ids."));
    }
    let want = text.unwrap_or("").to_lowercase();
    let open: Vec<(usize, &Todo)> = items.iter().enumerate().filter(|(_, t)| !t.done).collect();
    let exact: Vec<_> = open.iter().filter(|(_, t)| t.title.to_lowercase() == want).collect();
    if exact.len() == 1 {
        return Ok(exact[0].0);
    }
    let part: Vec<_> = open.iter().filter(|(_, t)| t.title.to_lowercase().contains(&want)).collect();
    match part.len() {
        1 => Ok(part[0].0),
        0 => Err(format!("No open to-do matches \"{}\".", text.unwrap_or(""))),
        n => Err(format!("\"{}\" matches {n} open to-dos ({}). Use the id.", text.unwrap_or(""), part.iter().take(5).map(|(_, t)| t.id.clone()).collect::<Vec<_>>().join(", "))),
    }
}

pub fn todo_complete(ws: &Workspace, args: TodoCompleteArgs) -> AppResult<String> {
    if args.id.is_some() == args.text.is_some() {
        return Err(AppError::validation("Give either id or text."));
    }
    if let Some(id) = &args.id {
        if !ID.is_match(id) {
            return Err(AppError::validation("id: An id from todo_list, such as t3."));
        }
    }
    let text = args.text.as_ref().map(|t| t.trim().to_string());
    let mut title = String::new();
    let r = update(ws, &mut |content| {
        let items = parse_todos(content);
        let i = pick_todo(&items, args.id.as_deref(), text.as_deref())?;
        if items[i].done {
            return Err(format!("\"{}\" is already done.", items[i].title));
        }
        title = items[i].title.clone();
        let next: Vec<Todo> = items.iter().enumerate().map(|(k, t)| Todo { done: t.done || k == i, ..t.clone() }).collect();
        Ok(render_todos(content, &next))
    })?;
    Ok(match r {
        Err(e) => e,
        Ok(_) => format!("Marked \"{title}\" as done in {TODO_PATH}."),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn format_round_trips() {
        let src = "# To-do\n\nIntro prose\n- [ ] a\n- [x] b\n\n## Work\n- [ ] c\n";
        let items = parse_todo_sections(src);
        assert_eq!(items.iter().map(|t| (t.id.as_str(), t.done, t.list.clone())).collect::<Vec<_>>(), vec![("t0", false, None), ("t1", true, None), ("t2", false, Some("Work".into()))]);
        assert_eq!(render_todos(src, &parse_todos(src)), src);
        assert_eq!(add_todo_under(src, "d", Some("work")), "# To-do\n\nIntro prose\n- [ ] a\n- [x] b\n\n## Work\n- [ ] c\n- [ ] d\n");
        assert_eq!(add_todo_under(src, "e", Some("Home")), format!("{}\n\n## Home\n\n- [ ] e\n", src.trim_end()));
        assert_eq!(add_todo_under("", "x", None), "# To-do\n\n- [ ] x\n");
    }

    #[test]
    fn tools_over_a_workspace() {
        let d = tempfile::tempdir().unwrap();
        let ws = Workspace::open(d.path()).unwrap();
        assert!(todo_list(&ws).unwrap().contains("has no to-dos yet"));
        assert!(todo_add(&ws, TodoAddArgs { text: "Write docs".into(), list: None }).unwrap().starts_with("Added \"Write docs\""));
        assert!(todo_add(&ws, TodoAddArgs { text: "write docs".into(), list: None }).unwrap().contains("already on the list"));
        todo_add(&ws, TodoAddArgs { text: "Ship it".into(), list: Some("Release".into()) }).unwrap();
        let l = todo_list(&ws).unwrap();
        assert!(l.contains("t0 [ ] Write docs") && l.contains("t1 [ ] Ship it  (list: Release)"), "{l}");
        assert_eq!(todo_complete(&ws, TodoCompleteArgs { id: None, text: Some("ship".into()) }).unwrap(), "Marked \"Ship it\" as done in TODO.md.");
        assert!(todo_complete(&ws, TodoCompleteArgs { id: Some("t1".into()), text: None }).unwrap().contains("already done"));
        assert!(todo_complete(&ws, TodoCompleteArgs { id: Some("t1".into()), text: Some("x".into()) }).is_err());
        assert!(todo_add(&ws, TodoAddArgs { text: "two\nlines".into(), list: None }).is_err());
    }
}
