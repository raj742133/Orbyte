//! Routing: the chat router (agent/route.ts: Claude Code by default, Antigravity for frontend-only work) and per-step
//! routing for missions (mission/route.ts). Pure, no I/O. Inputs are untrusted; the result only picks between two
//! providers the user connected.
use super::plan::{AgentKind, Effort, MissionNode, MissionRouting, RoutingMode};
use once_cell::sync::Lazy;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const DEFAULT_FRONTEND_PATTERNS: [&str; 6] = ["src/renderer/**", "**/*.tsx", "**/*.jsx", "**/*.css", "**/*.scss", "**/*.html"];

#[derive(Debug, Clone, PartialEq)]
pub struct RouteDecision {
    pub kind: AgentKind,
    pub reason: String,
    pub matched: Vec<String>,
}

fn norm(p: &str) -> String {
    let s = p.trim().replace('\\', "/");
    let s = s.strip_prefix("./").unwrap_or(&s);
    s.trim_start_matches('/').to_string()
}

/// Glob subset: `**` (any depth, also zero dirs), `*` (within one segment), `?`. Everything else is literal.
pub fn glob_to_regex(glob: &str) -> Regex {
    let g: Vec<char> = norm(glob).chars().collect();
    let mut re = String::from("(?i)^");
    let mut i = 0;
    while i < g.len() {
        let c = g[i];
        if c == '*' {
            if g.get(i + 1) == Some(&'*') {
                let slash = g.get(i + 2) == Some(&'/');
                re.push_str(if slash { "(?:.*/)?" } else { ".*" });
                i += if slash { 2 } else { 1 };
            } else {
                re.push_str("[^/]*");
            }
        } else if c == '?' {
            re.push_str("[^/]");
        } else {
            re.push_str(&regex::escape(&c.to_string()));
        }
        i += 1;
    }
    re.push('$');
    Regex::new(&re).unwrap_or_else(|_| Regex::new("^$").unwrap())
}

pub fn matches_any<S: AsRef<str>>(path: &str, patterns: &[S]) -> bool {
    let p = norm(path);
    patterns.iter().any(|g| glob_to_regex(g.as_ref()).is_match(&p))
}

static TOKEN: Lazy<Regex> = Lazy::new(|| Regex::new(r"^@?((?:[A-Za-z0-9_@.-]+/)*[A-Za-z0-9_@.-]+\.[A-Za-z][A-Za-z0-9]{0,7})$").unwrap());
static VERSION: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^v?\d+(\.\d+)+$").unwrap());
static LETTERS: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^[a-z]\.[a-z]$").unwrap());

fn tok_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '_' | '@' | '.' | '-' | '/')
}

/// File paths named in a prompt: `@path` mentions and bare tokens that look like a relative path with an extension.
/// (The JS regex uses a lookahead; here each candidate is tried longest first and the next character checked.)
pub fn mentioned_paths(prompt: &str) -> Vec<String> {
    let chars: Vec<char> = prompt.chars().collect();
    let follow_ok = |end: usize| -> bool {
        match chars.get(end) {
            None => true,
            Some(c) if c.is_whitespace() || matches!(c, ')' | '`' | '\'' | '"' | ',' | ':' | ';' | '!' | '?') => true,
            Some('.') => chars.get(end + 1).is_none_or(|c| c.is_whitespace()),
            _ => false,
        }
    };
    let mut out: Vec<String> = vec![];
    let mut i = 0;
    while i <= chars.len() {
        let at_start = i == 0 || matches!(chars[i - 1], '(' | '`' | '\'' | '"') || chars[i - 1].is_whitespace();
        if !at_start || i == chars.len() {
            i += 1;
            continue;
        }
        let mut run = i;
        while run < chars.len() && tok_char(chars[run]) {
            run += 1;
        }
        let mut found = None;
        for end in (i + 1..=run).rev() {
            let s: String = chars[i..end].iter().collect();
            if let Some(m) = TOKEN.captures(&s) {
                if follow_ok(end) {
                    found = Some((m[1].to_string(), end));
                    break;
                }
            }
        }
        match found {
            Some((p, end)) => {
                let p = norm(&p);
                if !(p.contains("..") || VERSION.is_match(&p) || LETTERS.is_match(&p) || p.chars().count() > 200) && !out.contains(&p) {
                    out.push(p);
                    if out.len() >= 50 {
                        break;
                    }
                }
                i = end;
            }
            None => i += 1,
        }
    }
    out
}

static PLANNING: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)\b(plan|planning|architect\w*|design doc|roadmap|strategy|spec(?:ification)?|migrat\w*|schema|database|security|threat|refactor (?:the )?(?:whole|entire|codebase)|trade-?offs?|why does|root cause|investigate|review (?:the|this|my)|ipc|main process|backend|api design)\b").unwrap()
});
/// Planning, architecture, review or backend-shaped prompts stay on Claude Code whatever files they name.
pub fn is_planning_prompt(prompt: &str) -> bool {
    PLANNING.is_match(prompt)
}

/// Chooses the agent for one chat turn. Antigravity only when every file in play matches a frontend pattern.
pub fn route_turn<S: AsRef<str>>(prompt: &str, mentioned: &[String], recent: &[String], patterns: &[S]) -> RouteDecision {
    if is_planning_prompt(prompt) {
        return RouteDecision { kind: AgentKind::ClaudeCode, reason: "planning or architecture request".into(), matched: vec![] };
    }
    let from_prompt = !mentioned.is_empty();
    let mut files: Vec<String> = vec![];
    for f in if from_prompt { mentioned } else { recent } {
        let f = norm(f);
        if !f.is_empty() && !files.contains(&f) {
            files.push(f);
        }
    }
    if files.is_empty() {
        return RouteDecision { kind: AgentKind::ClaudeCode, reason: "no files to match".into(), matched: vec![] };
    }
    let (front, other): (Vec<String>, Vec<String>) = files.iter().cloned().partition(|f| matches_any(f, patterns));
    if !front.is_empty() && !other.is_empty() {
        return RouteDecision { kind: AgentKind::ClaudeCode, reason: format!("mixed turn: {} is not frontend", other[0]), matched: other.into_iter().take(5).collect() };
    }
    if front.is_empty() {
        return RouteDecision { kind: AgentKind::ClaudeCode, reason: format!("no frontend files ({})", files[0]), matched: files.into_iter().take(5).collect() };
    }
    let more = if front.len() > 1 { format!(" +{}", front.len() - 1) } else { String::new() };
    RouteDecision { kind: AgentKind::AgentCli, reason: format!("matched {}{more}{}", front[0], if from_prompt { "" } else { " (recent changes)" }), matched: front.into_iter().take(5).collect() }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RouteSource {
    Locked,
    ByArea,
    Off,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Fallback {
    pub from: AgentKind,
    pub error: String,
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeRoute {
    pub kind: AgentKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<Effort>,
    pub reason: String,
    pub matched: Vec<String>,
    pub source: RouteSource,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub awaiting_fallback: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback: Option<Fallback>,
}

static EXT: Lazy<Regex> = Lazy::new(|| Regex::new(r"\.[A-Za-z0-9]{1,8}$").unwrap());
static FOLDER_MARK: Lazy<Regex> = Lazy::new(|| Regex::new(r"[^\s()]+/_\b").unwrap());

/// An owned path without an extension is a folder: it is matched as "something inside it".
fn as_file(p: &str) -> String {
    let n = p.replace('\\', "/");
    let n = n.trim_end_matches('/');
    let last = &n[n.rfind('/').map(|i| i + 1).unwrap_or(0)..];
    if EXT.is_match(last) {
        n.to_string()
    } else {
        format!("{n}/_")
    }
}
fn shown(p: &str) -> String {
    match p.strip_suffix("/_") {
        Some(x) => format!("{x}/"),
        None => p.to_string(),
    }
}

/// Chooses the agent for one step: a locked agent wins; routing off = the mission's provider kind; by-area = all
/// frontend files to Antigravity, planning/mixed/none to Claude Code.
pub fn route_node(node: &MissionNode, routing: Option<&MissionRouting>, mission_kind: AgentKind) -> NodeRoute {
    let target = |kind: AgentKind| {
        let t = match kind {
            AgentKind::AgentCli => routing.and_then(|r| r.frontend.as_ref()),
            AgentKind::ClaudeCode => routing.and_then(|r| r.default.as_ref()),
        };
        (t.and_then(|t| t.model.clone()), t.and_then(|t| t.effort))
    };
    let mk = |kind, (model, effort): (Option<String>, Option<Effort>), reason: String, matched, source| NodeRoute { kind, model, effort, reason, matched, source, awaiting_fallback: None, fallback: None };
    if let Some(a) = node.agent.as_ref().filter(|a| a.locked == Some(true)) {
        return mk(a.kind, (a.model.clone(), a.effort), "chosen for this step".into(), vec![], RouteSource::Locked);
    }
    let Some(r) = routing.filter(|r| r.mode != RoutingMode::Off) else {
        let t = if routing.is_some() { target(mission_kind) } else { (None, None) };
        return mk(mission_kind, t, "routing is off: the mission provider runs every step".into(), vec![], RouteSource::Off);
    };
    let text = format!("{}\n{}", node.title, node.prompt);
    if is_planning_prompt(&text) {
        return mk(AgentKind::ClaudeCode, target(AgentKind::ClaudeCode), "planning or architecture step".into(), vec![], RouteSource::ByArea);
    }
    let mut files: Vec<String> = vec![];
    for f in node.owned_paths.iter().map(|p| as_file(p)).chain(mentioned_paths(&node.prompt)) {
        if !files.contains(&f) {
            files.push(f);
        }
    }
    let d = match &r.patterns {
        Some(p) => route_turn(&node.prompt, &files, &[], p),
        None => route_turn(&node.prompt, &files, &[], &DEFAULT_FRONTEND_PATTERNS),
    };
    let matched = d.matched.iter().map(|m| shown(m)).collect();
    let reason = FOLDER_MARK.replace_all(&d.reason, |c: &regex::Captures| shown(&c[0])).to_string();
    mk(d.kind, target(d.kind), reason, matched, RouteSource::ByArea)
}

/// Routes for every step of a plan, in plan order.
pub fn route_plan(nodes: &[MissionNode], routing: Option<&MissionRouting>, mission_kind: AgentKind) -> BTreeMap<String, NodeRoute> {
    nodes.iter().map(|n| (n.id.clone(), route_node(n, routing, mission_kind))).collect()
}

#[cfg(test)]
mod tests {
    use super::super::plan::{parse_plan, NodeAgent, RouteTarget};
    use super::*;

    #[test]
    fn globs() {
        assert!(glob_to_regex("src/renderer/**").is_match("src/renderer/src/App.tsx"));
        assert!(glob_to_regex("**/*.tsx").is_match("App.tsx"));
        assert!(glob_to_regex("**/*.tsx").is_match("a/b/App.tsx"));
        assert!(!glob_to_regex("*.css").is_match("a/x.css"));
        assert!(glob_to_regex("src/*.ts").is_match("src/a.ts"));
        assert!(matches_any("src\\renderer\\x.ts", &DEFAULT_FRONTEND_PATTERNS));
        assert!(!matches_any("src/main/index.ts", &DEFAULT_FRONTEND_PATTERNS));
        assert!(matches_any("styles/app.SCSS", &DEFAULT_FRONTEND_PATTERNS));
        assert!(glob_to_regex("a+b.css").is_match("a+b.css"));
        assert!(!glob_to_regex("a+b.css").is_match("aab.css"));
    }

    #[test]
    fn mentioned() {
        assert_eq!(mentioned_paths("fix @src/renderer/App.tsx and styles/app.css, see v1.2.3"), ["src/renderer/App.tsx", "styles/app.css"]);
        assert!(mentioned_paths("look at ../secret.txt").is_empty());
        assert!(mentioned_paths("no files here").is_empty());
        assert_eq!(mentioned_paths("edit (a/b.ts). then c.css."), ["a/b.ts", "c.css"]);
    }

    #[test]
    fn turns() {
        let none: [&str; 0] = [];
        let _ = none;
        let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        let r = route_turn("make the header blue", &s(&["src/renderer/src/App.tsx", "src/renderer/styles/app.css"]), &[], &DEFAULT_FRONTEND_PATTERNS);
        assert_eq!((r.kind, r.reason.as_str()), (AgentKind::AgentCli, "matched src/renderer/src/App.tsx +1"));
        let r = route_turn("update both", &s(&["src/renderer/App.tsx", "src/main/index.ts"]), &[], &DEFAULT_FRONTEND_PATTERNS);
        assert!(r.kind == AgentKind::ClaudeCode && r.reason.starts_with("mixed turn"));
        assert_eq!(route_turn("plan the architecture for the toolbar", &s(&["src/renderer/App.tsx"]), &[], &DEFAULT_FRONTEND_PATTERNS).kind, AgentKind::ClaudeCode);
        assert_eq!(route_turn("hello", &[], &[], &DEFAULT_FRONTEND_PATTERNS).reason, "no files to match");
        assert_eq!(route_turn("tweak spacing", &[], &s(&["src/renderer/a.css"]), &DEFAULT_FRONTEND_PATTERNS).reason, "matched src/renderer/a.css (recent changes)");
        assert_eq!(route_turn("x", &s(&["web/page.vue"]), &[], &["web/**"]).kind, AgentKind::AgentCli);
        assert!(is_planning_prompt("Design doc for the IPC layer"));
        assert!(!is_planning_prompt("make the button bigger"));
    }

    const AGY: &str = "00000000-0000-4000-8000-0000000000a1";
    fn routing() -> MissionRouting {
        MissionRouting {
            mode: RoutingMode::ByArea,
            frontend: Some(RouteTarget { provider_id: Some(AGY.into()), model: Some("gemini-4-hydrogen".into()), effort: Some(Effort::High) }),
            default: Some(RouteTarget { provider_id: None, model: None, effort: Some(Effort::Medium) }),
            patterns: None,
        }
    }
    fn node(title: &str, prompt: &str, owned: &[&str]) -> MissionNode {
        MissionNode { id: "a".into(), title: title.into(), prompt: prompt.into(), depends_on: vec![], owned_paths: owned.iter().map(|s| s.to_string()).collect(), timeout_ms: 600_000, max_retries: 0, agent: None }
    }

    #[test]
    fn route_nodes() {
        let r = route_node(&node("step", "Restyle the header", &["src/renderer/Header.tsx", "src/renderer/app.css"]), Some(&routing()), AgentKind::ClaudeCode);
        assert_eq!((r.kind, r.model.as_deref(), r.effort, r.source), (AgentKind::AgentCli, Some("gemini-4-hydrogen"), Some(Effort::High), RouteSource::ByArea));
        assert!(r.reason.starts_with("matched src/renderer/Header.tsx +1"));
        let r = route_node(&node("step", "Polish the UI", &["src/renderer"]), Some(&routing()), AgentKind::ClaudeCode);
        assert_eq!((r.kind, r.reason.as_str()), (AgentKind::AgentCli, "matched src/renderer/"));
        let r = route_node(&node("Plan", "Plan the architecture for sync", &["src/renderer/x.tsx"]), Some(&routing()), AgentKind::ClaudeCode);
        assert_eq!((r.kind, r.effort, r.reason.as_str()), (AgentKind::ClaudeCode, Some(Effort::Medium), "planning or architecture step"));
        assert_eq!(route_node(&node("step", "Fix the handler", &["src/main/ipc.ts"]), Some(&routing()), AgentKind::ClaudeCode).kind, AgentKind::ClaudeCode);
        assert!(route_node(&node("step", "Wire it", &["src/renderer/a.tsx", "src/main/b.ts"]), Some(&routing()), AgentKind::ClaudeCode).reason.starts_with("mixed turn"));
        assert_eq!(route_node(&node("step", "Tidy up", &[]), Some(&routing()), AgentKind::ClaudeCode).reason, "no files to match");
        let mut locked = node("step", "x", &["src/renderer/a.tsx"]);
        locked.agent = Some(NodeAgent { kind: AgentKind::ClaudeCode, model: None, effort: Some(Effort::Low), locked: Some(true) });
        let r = route_node(&locked, Some(&routing()), AgentKind::ClaudeCode);
        assert_eq!((r.kind, r.effort, r.source), (AgentKind::ClaudeCode, Some(Effort::Low), RouteSource::Locked));
        assert_eq!(route_node(&node("s", "x", &["a.css"]), None, AgentKind::ClaudeCode).source, RouteSource::Off);
        let off = MissionRouting { mode: RoutingMode::Off, frontend: None, default: None, patterns: None };
        assert_eq!(route_node(&node("s", "x", &["a.css"]), Some(&off), AgentKind::AgentCli).kind, AgentKind::AgentCli);
    }

    #[test]
    fn plan_schema_validates_routing_and_agents() {
        use serde_json::json;
        let base = json!({ "title": "t", "nodes": [{ "id": "a", "title": "a", "prompt": "p" }] });
        let with = |k: &str, v: serde_json::Value| {
            let mut b = base.clone();
            b[k] = v;
            b
        };
        assert!(parse_plan(&with("routing", serde_json::to_value(routing()).unwrap())).is_ok());
        assert!(parse_plan(&with("routing", json!({ "mode": "by-area" }))).is_err());
        assert!(parse_plan(&with("routing", json!({ "mode": "by-area", "frontend": { "providerId": AGY, "model": "--danger" } }))).is_err());
        assert!(parse_plan(&with("nodes", json!([{ "id": "a", "title": "a", "prompt": "p", "agent": { "kind": "shell" } }]))).is_err());
    }
}
