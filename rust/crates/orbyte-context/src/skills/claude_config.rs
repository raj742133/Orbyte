//! Claude pane: the skills, agents, slash commands, rules and settings files Claude Code loads for this project and
//! for the user. The renderer gets names, descriptions and an opaque id; absolute paths stay here. Plugin items are
//! read-only. File text is untrusted and only ever displayed.
use super::discover::{discover_skills, head, parse_frontmatter, DiscoverRoots};
use crate::{clip_chars, validation};
use once_cell::sync::Lazy;
use orbyte_core::{AppError, AppResult};
use regex::Regex;
use serde::Serialize;
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashMap};
use std::io::Read;
use std::path::{Path, PathBuf};

const MAX_ITEMS: usize = 600;
const MAX_READ: u64 = 64 * 1024;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeItem {
    pub id: String,
    pub kind: &'static str,
    pub origin: &'static str,
    pub name: String,
    pub description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plugin: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ClaudeItemList {
    pub items: Vec<ClaudeItem>,
    pub truncated: bool,
}

/// id → file of the last listing. Only ids that listing produced are readable or writable.
pub type Files = parking_lot::Mutex<HashMap<String, PathBuf>>;

fn md_files(dir: &Path, depth: usize) -> Vec<PathBuf> {
    if depth > 3 {
        return vec![];
    }
    let Ok(rd) = std::fs::read_dir(dir) else { return vec![] };
    let mut ents: Vec<_> = rd.filter_map(Result::ok).collect();
    ents.sort_by_key(|e| e.file_name());
    let mut out = vec![];
    for e in ents {
        let Ok(ft) = e.file_type() else { continue };
        if ft.is_symlink() {
            continue;
        }
        if ft.is_dir() {
            out.extend(md_files(&e.path(), depth + 1));
        } else if ft.is_file() && e.file_name().to_string_lossy().to_lowercase().ends_with(".md") {
            out.push(e.path());
        }
    }
    out
}

fn rel_parts(base: &Path, file: &Path) -> Vec<String> {
    file.strip_prefix(base).map(|r| r.components().map(|c| c.as_os_str().to_string_lossy().to_string()).collect()).unwrap_or_default()
}

fn stem(base: &Path, file: &Path) -> String {
    let s = rel_parts(base, file).join(":");
    match s.len().checked_sub(3) {
        Some(n) if s[n..].eq_ignore_ascii_case(".md") => s[..n].to_string(),
        _ => s,
    }
}

pub fn discover_claude_config(roots: &DiscoverRoots, files: &Files) -> ClaudeItemList {
    let mut next: HashMap<String, PathBuf> = HashMap::new();
    let mut items: Vec<ClaudeItem> = vec![];
    let mut add = |kind: &'static str, origin: &'static str, name: String, description: String, file: PathBuf, plugin: Option<String>| {
        let id = clip_chars(&format!("{kind}:{origin}:{}:{name}", plugin.as_deref().unwrap_or("")), 300);
        if next.contains_key(&id) || items.len() >= MAX_ITEMS {
            return;
        }
        let project_path = match (&roots.project_root, origin) {
            (Some(root), "project") => Some(rel_parts(root, &file).join("/")),
            _ => None,
        };
        next.insert(id.clone(), file);
        items.push(ClaudeItem { id, kind, origin, name: clip_chars(&name, 120), description: clip_chars(&description, 500), plugin: plugin.map(|p| clip_chars(&p, 80)), project_path });
    };
    let skills = discover_skills(roots);
    for s in &skills.skills {
        add("skill", s.origin, s.name.clone(), s.description.clone(), s.file.clone(), s.plugin.clone());
    }
    let mut places: Vec<(&'static str, PathBuf)> = vec![];
    if let Some(p) = &roots.project_root {
        places.push(("project", p.join(".claude")));
    }
    places.push(("user", roots.claude_home.clone()));
    for (origin, base) in &places {
        for kind in ["agents", "commands"] {
            let dir = base.join(kind);
            for f in md_files(&dir, 0) {
                let fm = parse_frontmatter(&head(&f).unwrap_or_default());
                let name = if kind == "agents" { fm.name.unwrap_or_else(|| stem(&dir, &f)) } else { format!("/{}", stem(&dir, &f)) };
                add(if kind == "agents" { "agent" } else { "command" }, origin, name, fm.description.unwrap_or_default(), f, None);
            }
        }
        let rules = base.join("rules");
        for f in md_files(&rules, 0) {
            add("rule", origin, format!("rules/{}", stem(&rules, &f)), String::new(), f, None);
        }
    }
    let mut rule_files: Vec<(&'static str, PathBuf)> = vec![];
    if let Some(p) = &roots.project_root {
        rule_files.push(("project", p.join("CLAUDE.md")));
        rule_files.push(("project", p.join(".claude").join("CLAUDE.md")));
    }
    rule_files.push(("user", roots.claude_home.join("CLAUDE.md")));
    for (origin, f) in rule_files {
        if head(&f).is_some() {
            let (n, d) = if origin == "user" { ("~/.claude/CLAUDE.md", "Your instructions for every project") } else { ("CLAUDE.md", "Instructions for this project") };
            add("rule", origin, n.into(), d.into(), f, None);
        }
    }
    let mut settings: Vec<(&'static str, PathBuf, &str, &str)> = vec![];
    if let Some(p) = &roots.project_root {
        settings.push(("project", p.join(".claude").join("settings.json"), ".claude/settings.json", "Shared project settings"));
        settings.push(("project", p.join(".claude").join("settings.local.json"), ".claude/settings.local.json", "Your local project settings (not committed)"));
    }
    settings.push(("user", roots.claude_home.join("settings.json"), "~/.claude/settings.json", "Your settings for every project"));
    for (origin, f, name, desc) in settings {
        if head(&f).is_some() {
            add("settings", origin, name.into(), desc.into(), f, None);
        }
    }
    *files.lock() = next;
    let order = |k: &str| match k {
        "settings" => 0,
        "rule" => 1,
        "skill" => 2,
        "agent" => 3,
        _ => 4,
    };
    items.sort_by(|a, b| order(a.kind).cmp(&order(b.kind)).then(a.origin.cmp(b.origin)).then(a.name.cmp(&b.name)));
    let truncated = items.len() >= MAX_ITEMS || skills.truncated;
    ClaudeItemList { items, truncated }
}

fn listed(files: &Files, id: &str) -> AppResult<PathBuf> {
    files.lock().get(id).cloned().ok_or_else(|| AppError::not_found("That item is no longer listed. Refresh the list."))
}

pub fn read_claude_item(files: &Files, id: &str) -> AppResult<Value> {
    let file = listed(files, id)?;
    let st = std::fs::symlink_metadata(&file)?;
    if !st.is_file() {
        return Err(AppError::not_found("That item is not a file."));
    }
    let mut buf = vec![];
    std::fs::File::open(&file)?.take(MAX_READ).read_to_end(&mut buf)?;
    Ok(serde_json::json!({ "text": String::from_utf8_lossy(&buf), "truncated": st.len() > MAX_READ }))
}

pub fn write_claude_item(files: &Files, id: &str, text: &str) -> AppResult<Value> {
    let file = listed(files, id)?;
    if id.split(':').nth(1) == Some("plugin") {
        return Err(validation("Plugin items are read-only."));
    }
    let st = std::fs::symlink_metadata(&file)?;
    if !st.is_file() {
        return Err(AppError::not_found("That item is not a file."));
    }
    if st.len() > MAX_READ {
        return Err(validation("That file is too large to edit here; open it in an editor."));
    }
    if id.starts_with("settings:") && !matches!(serde_json::from_str::<Value>(text), Ok(Value::Object(_))) {
        return Err(validation("Settings must be a JSON object. Nothing was saved."));
    }
    std::fs::write(&file, text)?;
    Ok(serde_json::json!({ "saved": true }))
}

fn copy_no_links(src: &Path, dst: &Path) -> std::io::Result<()> {
    std::fs::create_dir(dst)?;
    for e in std::fs::read_dir(src)? {
        let e = e?;
        let ft = e.file_type()?;
        if ft.is_symlink() {
            continue;
        }
        if ft.is_dir() {
            copy_no_links(&e.path(), &dst.join(e.file_name()))?;
        } else {
            std::fs::copy(e.path(), dst.join(e.file_name()))?;
        }
    }
    Ok(())
}

/// Copies an agent, command, skill (its whole folder) or rule between `~/.claude` and the project's `.claude`, at the
/// same relative path. Never overwrites, skips links, refuses settings and plugin items.
pub fn copy_claude_item(roots: &DiscoverRoots, files: &Files, id: &str, to: &str) -> AppResult<ClaudeItemList> {
    let file = listed(files, id)?;
    let mut it = id.split(':');
    let (kind, origin) = (it.next().unwrap_or(""), it.next().unwrap_or(""));
    if kind == "settings" {
        return Err(validation("Settings files are not copied; edit the one you want."));
    }
    if (origin != "user" && origin != "project") || origin == to {
        return Err(validation("Only your own and project items can be copied to the other place."));
    }
    let Some(root) = &roots.project_root else { return Err(validation("Open a folder first.")) };
    let base = |o: &str| if o == "user" { roots.claude_home.clone() } else { root.join(".claude") };
    let src = if kind == "skill" { file.parent().map(Path::to_path_buf).unwrap_or(file.clone()) } else { file.clone() };
    let rel = src.strip_prefix(base(origin)).map(Path::to_path_buf).map_err(|_| validation("This item lives outside .claude and cannot be copied."))?;
    if rel.as_os_str().is_empty() {
        return Err(validation("This item lives outside .claude and cannot be copied."));
    }
    let target = base(to).join(&rel);
    if let Some(p) = target.parent() {
        std::fs::create_dir_all(p)?;
    }
    if std::fs::symlink_metadata(&target).is_ok() {
        return Err(validation("An item with that name is already there."));
    }
    if std::fs::symlink_metadata(&src)?.file_type().is_symlink() {
        return Err(validation("This item is a link and cannot be copied."));
    }
    let r = if kind == "skill" {
        copy_no_links(&src, &target)
    } else {
        std::fs::OpenOptions::new().write(true).create_new(true).open(&target).and_then(|mut f| std::io::copy(&mut std::fs::File::open(&src)?, &mut f).map(|_| ()))
    };
    r.map_err(|e| if e.kind() == std::io::ErrorKind::AlreadyExists { validation("An item with that name is already there.") } else { AppError::from(e) })?;
    Ok(discover_claude_config(roots, files))
}

static NEW_ITEM_NAME: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[a-z0-9][a-z0-9-]{0,63}$").unwrap());

/// Creates a new agent, command, skill or rule from a template. Never overwrites.
pub fn create_claude_item(roots: &DiscoverRoots, files: &Files, kind: &str, scope: &str, name: &str) -> AppResult<ClaudeItemList> {
    if !NEW_ITEM_NAME.is_match(name) {
        return Err(validation("Use lowercase letters, digits and dashes."));
    }
    let base = match (scope, &roots.project_root) {
        ("user", _) => roots.claude_home.clone(),
        (_, Some(p)) => p.join(".claude"),
        _ => return Err(validation("Open a folder first.")),
    };
    let (file, text) = match kind {
        "agent" => (base.join("agents").join(format!("{name}.md")), format!("---\nname: {name}\ndescription: When Claude should use this agent\n---\n\nYou are a focused agent. Describe its job here.\n")),
        "command" => (base.join("commands").join(format!("{name}.md")), "---\ndescription: What this command does\n---\n\nThe prompt Claude runs when you type this command. $ARGUMENTS is what follows it.\n".to_string()),
        "skill" => (base.join("skills").join(name).join("SKILL.md"), format!("---\nname: {name}\ndescription: When Claude should use this skill\n---\n\n# {name}\n\nSteps Claude follows.\n")),
        _ => (base.join("rules").join(format!("{name}.md")), format!("# {name}\n\nA rule Claude follows in this scope.\n")),
    };
    if let Some(p) = file.parent() {
        std::fs::create_dir_all(p)?;
    }
    use std::io::Write;
    match std::fs::OpenOptions::new().write(true).create_new(true).open(&file) {
        Ok(mut f) => f.write_all(text.as_bytes())?,
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => return Err(validation("An item with that name already exists.")),
        Err(e) => return Err(e.into()),
    }
    Ok(discover_claude_config(roots, files))
}

// ---- turning Claude Code plugins and skills on or off (enabledPlugins / skillOverrides of ~/.claude/settings.json) ----

static PLUGIN_ID: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[A-Za-z0-9._-]{1,100}@[A-Za-z0-9._-]{1,100}$").unwrap());
const OVERRIDES: [&str; 4] = ["on", "name-only", "user-invocable-only", "off"];

fn read_json(file: &Path) -> AppResult<(Map<String, Value>, bool)> {
    let text = match std::fs::read_to_string(file) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok((Map::new(), false)),
        Err(e) => return Err(AppError::internal(e)),
    };
    match serde_json::from_str::<Value>(&text) {
        Err(_) => Err(validation(format!("{} is not valid JSON. Fix it first; nothing was changed.", if file.ends_with("settings.json") { "~/.claude/settings.json" } else { "A Claude Code file" }))),
        Ok(Value::Object(m)) => Ok((m, true)),
        Ok(_) => Err(validation("Claude Code settings must be a JSON object; nothing was changed.")),
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct PluginRow {
    pub id: String,
    pub name: String,
    pub marketplace: String,
    pub enabled: bool,
    pub installed: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeToggles {
    pub plugins: Vec<PluginRow>,
    pub skill_overrides: BTreeMap<String, String>,
    pub settings_exists: bool,
}

pub fn read_claude_toggles(claude_home: &Path) -> ClaudeToggles {
    let (settings, exists) = read_json(&claude_home.join("settings.json")).unwrap_or((Map::new(), false));
    let (installed, _) = read_json(&claude_home.join("plugins").join("installed_plugins.json")).unwrap_or((Map::new(), false));
    let enabled = settings.get("enabledPlugins").and_then(Value::as_object).cloned().unwrap_or_default();
    let mut ids: Vec<String> = installed.get("plugins").and_then(Value::as_object).map(|m| m.keys().filter(|k| PLUGIN_ID.is_match(k)).cloned().collect()).unwrap_or_default();
    for k in enabled.keys() {
        if PLUGIN_ID.is_match(k) && !ids.contains(k) {
            ids.push(k.clone());
        }
    }
    let mut plugins: Vec<PluginRow> = ids
        .into_iter()
        .take(200)
        .map(|id| {
            let at = id.rfind('@').unwrap();
            PluginRow { name: id[..at].into(), marketplace: id[at + 1..].into(), enabled: enabled.get(&id) == Some(&Value::Bool(true)), installed: true, id }
        })
        .collect();
    plugins.sort_by(|a, b| a.name.cmp(&b.name));
    let mut skill_overrides = BTreeMap::new();
    if let Some(raw) = settings.get("skillOverrides").and_then(Value::as_object) {
        for (k, v) in raw.iter().take(600) {
            if let Some(s) = v.as_str().filter(|s| OVERRIDES.contains(s)) {
                if k.chars().count() <= 200 {
                    skill_overrides.insert(k.clone(), s.to_string());
                }
            }
        }
    }
    ClaudeToggles { plugins, skill_overrides, settings_exists: exists }
}

/// `ClaudeTogglesChange`: plugin id → on/off, skill name → "on"/"off".
#[derive(Debug, Clone, Default)]
pub struct TogglesChange {
    pub plugins: Vec<(String, bool)>,
    pub skills: Vec<(String, bool)>,
}

/// Pure: the settings object with the change applied (only enabledPlugins and skillOverrides are touched).
pub fn apply_toggles(data: &Map<String, Value>, change: &TogglesChange) -> Map<String, Value> {
    let mut next = data.clone();
    if !change.plugins.is_empty() {
        let mut ep = data.get("enabledPlugins").and_then(Value::as_object).cloned().unwrap_or_default();
        for (id, on) in &change.plugins {
            if PLUGIN_ID.is_match(id) {
                ep.insert(id.clone(), Value::Bool(*on));
            }
        }
        next.insert("enabledPlugins".into(), Value::Object(ep));
    }
    if !change.skills.is_empty() {
        let mut so = data.get("skillOverrides").and_then(Value::as_object).cloned().unwrap_or_default();
        for (name, on) in &change.skills {
            if *on {
                so.shift_remove(name);
            } else {
                so.insert(name.clone(), Value::String("off".into()));
            }
        }
        if so.is_empty() {
            next.shift_remove("skillOverrides");
        } else {
            next.insert("skillOverrides".into(), Value::Object(so));
        }
    }
    next
}

/// Pure: a short, plain-text list of what a change does, for the confirm dialog.
pub fn describe_toggles(change: &TogglesChange) -> String {
    let list = |xs: &[String]| {
        let mut s = xs.iter().take(12).cloned().collect::<Vec<_>>().join(", ");
        if xs.len() > 12 {
            s.push_str(&format!(", and {} more", xs.len() - 12));
        }
        s
    };
    let pick = |v: &[(String, bool)], want: bool| v.iter().filter(|x| x.1 == want).map(|x| x.0.clone()).collect::<Vec<_>>();
    let plural = |n: usize| if n > 1 { "s" } else { "" };
    let (on, off, son, soff) = (pick(&change.plugins, true), pick(&change.plugins, false), pick(&change.skills, true), pick(&change.skills, false));
    let mut lines = vec![];
    if !on.is_empty() {
        lines.push(format!("Turn on plugin{}: {}", plural(on.len()), list(&on)));
    }
    if !off.is_empty() {
        lines.push(format!("Turn off plugin{} (their skills, agents, commands, hooks and MCP servers): {}", plural(off.len()), list(&off)));
    }
    if !son.is_empty() {
        lines.push(format!("Show skill{} again: {}", plural(son.len()), list(&son)));
    }
    if !soff.is_empty() {
        lines.push(format!("Hide skill{} from Claude and /name: {}", plural(soff.len()), list(&soff)));
    }
    lines.join("\n")
}

/// Writes the change after `confirmed` says yes. The previous file is copied to settings.json.orbyte-backup first;
/// the new one is written to a temp file and renamed over it. `confirm` gets the plain-text detail.
pub async fn set_claude_toggles<F, Fut>(claude_home: &Path, change: &TogglesChange, confirm: F) -> AppResult<Value>
where
    F: FnOnce(String) -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    let with_saved = |saved: bool| {
        let mut v = serde_json::to_value(read_claude_toggles(claude_home)).unwrap_or_default();
        v["saved"] = Value::Bool(saved);
        v
    };
    let file = claude_home.join("settings.json");
    let detail = describe_toggles(change);
    if detail.is_empty() {
        return Ok(with_saved(false));
    }
    let (data, exists) = read_json(&file)?;
    let msg = format!("{detail}\n\nWrites ~/.claude/settings.json (enabledPlugins / skillOverrides only). A copy of the current file is saved as settings.json.orbyte-backup. Applies to Claude Code sessions started after this, in the terminal and in Orbyte.");
    if !confirm(msg).await {
        return Ok(with_saved(false));
    }
    std::fs::create_dir_all(claude_home)?;
    if exists {
        std::fs::copy(&file, claude_home.join("settings.json.orbyte-backup"))?;
    }
    let tmp = claude_home.join("settings.json.orbyte-tmp");
    std::fs::write(&tmp, crate::context::hooks::pretty(&Value::Object(apply_toggles(&data, change))))?;
    std::fs::rename(&tmp, &file)?;
    Ok(with_saved(true))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn setup() -> (tempfile::TempDir, tempfile::TempDir, DiscoverRoots, Files) {
        let home = tempfile::tempdir().unwrap();
        let proj = tempfile::tempdir().unwrap();
        let roots = DiscoverRoots { claude_home: home.path().into(), project_root: Some(proj.path().into()) };
        (home, proj, roots, Files::default())
    }

    #[test]
    fn lists_reads_writes_creates_and_copies() {
        let (home, proj, roots, files) = setup();
        fs::create_dir_all(home.path().join("agents")).unwrap();
        fs::write(home.path().join("agents/rev.md"), "---\nname: reviewer\ndescription: Reviews\n---\n").unwrap();
        fs::create_dir_all(home.path().join("commands/git")).unwrap();
        fs::write(home.path().join("commands/git/ship.md"), "---\ndescription: Ship\n---\n").unwrap();
        fs::write(home.path().join("settings.json"), "{}").unwrap();
        fs::write(proj.path().join("CLAUDE.md"), "# rules").unwrap();
        let l = discover_claude_config(&roots, &files);
        let ids: Vec<&str> = l.items.iter().map(|i| i.id.as_str()).collect();
        assert_eq!(ids, ["settings:user::~/.claude/settings.json", "rule:project::CLAUDE.md", "agent:user::reviewer", "command:user::/git:ship"]);
        assert_eq!(l.items[1].project_path.as_deref(), Some("CLAUDE.md"));
        assert_eq!(read_claude_item(&files, "agent:user::reviewer").unwrap()["text"].as_str().unwrap().lines().next(), Some("---"));
        assert!(read_claude_item(&files, "nope").is_err());
        assert!(write_claude_item(&files, "settings:user::~/.claude/settings.json", "[1]").is_err());
        write_claude_item(&files, "settings:user::~/.claude/settings.json", "{\"a\":1}").unwrap();

        let l = create_claude_item(&roots, &files, "skill", "project", "my-skill").unwrap();
        assert!(proj.path().join(".claude/skills/my-skill/SKILL.md").exists());
        assert!(l.items.iter().any(|i| i.id == "skill:project::my-skill"));
        assert!(create_claude_item(&roots, &files, "skill", "project", "my-skill").is_err());
        assert!(create_claude_item(&roots, &files, "rule", "user", "Bad Name").is_err());

        copy_claude_item(&roots, &files, "skill:project::my-skill", "user").unwrap();
        assert!(home.path().join("skills/my-skill/SKILL.md").exists());
        assert!(copy_claude_item(&roots, &files, "skill:project::my-skill", "user").is_err(), "never overwrites");
        assert!(copy_claude_item(&roots, &files, "settings:user::~/.claude/settings.json", "project").is_err());
        copy_claude_item(&roots, &files, "agent:user::reviewer", "project").unwrap();
        assert!(proj.path().join(".claude/agents/rev.md").exists());
    }

    #[tokio::test]
    async fn toggles_touch_only_their_keys_and_back_up() {
        let (home, _p, _r, _f) = setup();
        fs::create_dir_all(home.path().join("plugins")).unwrap();
        fs::write(home.path().join("plugins/installed_plugins.json"), r#"{"plugins":{"tools@mkt":{},"bad id":{}}}"#).unwrap();
        fs::write(home.path().join("settings.json"), r#"{"model":"x","skillOverrides":{"a":"off","b":"weird"}}"#).unwrap();
        let t = read_claude_toggles(home.path());
        assert_eq!(t.plugins.len(), 1);
        assert!(!t.plugins[0].enabled);
        assert_eq!(t.skill_overrides.len(), 1);
        let change = TogglesChange { plugins: vec![("tools@mkt".into(), true)], skills: vec![("a".into(), true), ("c".into(), false)] };
        assert!(describe_toggles(&change).contains("Turn on plugin: tools@mkt"));
        let v = set_claude_toggles(home.path(), &change, |_| async { false }).await.unwrap();
        assert_eq!(v["saved"], false);
        let v = set_claude_toggles(home.path(), &change, |_| async { true }).await.unwrap();
        assert_eq!(v["saved"], true);
        assert_eq!(v["plugins"][0]["enabled"], true);
        let s: Value = serde_json::from_str(&fs::read_to_string(home.path().join("settings.json")).unwrap()).unwrap();
        assert_eq!(s, serde_json::json!({ "model": "x", "skillOverrides": { "b": "weird", "c": "off" }, "enabledPlugins": { "tools@mkt": true } }));
        assert!(home.path().join("settings.json.orbyte-backup").exists());
    }
}
