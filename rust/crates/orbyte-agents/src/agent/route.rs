//! Per-turn routing for plain chats (agent/route.ts): Claude Code by default, Antigravity for frontend-only work.
//! Pure functions; inputs are untrusted and only pick between two providers the user already connected.
use once_cell::sync::Lazy;
use regex::Regex;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RouteTurn {
    /// `claude-code` or `agent-cli`.
    pub kind: &'static str,
    pub reason: String,
    pub matched: Vec<String>,
}

pub const DEFAULT_FRONTEND_PATTERNS: [&str; 6] = ["src/renderer/**", "**/*.tsx", "**/*.jsx", "**/*.css", "**/*.scss", "**/*.html"];

fn norm(p: &str) -> String {
    let s = p.trim().replace('\\', "/");
    let s = s.strip_prefix("./").unwrap_or(&s).to_string();
    s.trim_start_matches('/').to_string()
}

/// Glob subset: `**` (any depth, also zero dirs), `*` (one segment), `?`. Everything else is literal. Case-insensitive.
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
                i += if slash { 3 } else { 2 };
                continue;
            }
            re.push_str("[^/]*");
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

pub fn matches_any(path: &str, patterns: &[String]) -> bool {
    let p = norm(path);
    patterns.iter().any(|g| glob_to_regex(g).is_match(&p))
}

static MENTION: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r#"(?:^|[\s(`'"])@?((?:[A-Za-z0-9_@.-]+/)*[A-Za-z0-9_@.-]+\.[A-Za-z][A-Za-z0-9]{0,7})(?:$|[\s)`'",:;!?]|\.(?:\s|$))"#).unwrap()
});
static VERSION: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^v?\d+(\.\d+)+$").unwrap());
static ABBREV: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^[a-z]\.[a-z]$").unwrap());

/// File paths named in a prompt: `@path` mentions and bare tokens that look like a relative path with an extension.
pub fn mentioned_paths(prompt: &str) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    let mut pos = 0;
    while pos <= prompt.len() {
        let Some(c) = MENTION.captures_at(prompt, pos) else { break };
        let g = c.get(1).unwrap();
        // The terminator is not consumed (a JS lookahead): the next match may start on it.
        pos = g.end();
        let p = norm(g.as_str());
        if p.contains("..") || VERSION.is_match(&p) || ABBREV.is_match(&p) || p.chars().count() > 200 {
            continue;
        }
        if !out.contains(&p) {
            out.push(p);
        }
        if out.len() >= 50 {
            break;
        }
    }
    out
}

static PLANNING: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)\b(plan|planning|architect\w*|design doc|roadmap|strategy|spec(?:ification)?|migrat\w*|schema|database|security|threat|refactor (?:the )?(?:whole|entire|codebase)|trade-?offs?|why does|root cause|investigate|review (?:the|this|my)|ipc|main process|backend|api design)\b").unwrap()
});
pub fn is_planning_prompt(prompt: &str) -> bool {
    PLANNING.is_match(prompt)
}

/// Chooses the agent for one chat turn. Antigravity only when every file in play matches a frontend pattern.
pub fn route_turn(prompt: &str, mentioned: &[String], recent: &[String], patterns: &[String]) -> RouteTurn {
    if is_planning_prompt(prompt) {
        return RouteTurn { kind: "claude-code", reason: "planning or architecture request".into(), matched: vec![] };
    }
    let from_prompt = !mentioned.is_empty();
    let mut files: Vec<String> = vec![];
    for f in (if from_prompt { mentioned } else { recent }).iter().map(|f| norm(f)).filter(|f| !f.is_empty()) {
        if !files.contains(&f) {
            files.push(f);
        }
    }
    if files.is_empty() {
        return RouteTurn { kind: "claude-code", reason: "no files to match".into(), matched: vec![] };
    }
    let front: Vec<String> = files.iter().filter(|f| matches_any(f, patterns)).cloned().collect();
    let other: Vec<String> = files.iter().filter(|f| !matches_any(f, patterns)).cloned().collect();
    if !front.is_empty() && !other.is_empty() {
        return RouteTurn { kind: "claude-code", reason: format!("mixed turn: {} is not frontend", other[0]), matched: other.into_iter().take(5).collect() };
    }
    if front.is_empty() {
        return RouteTurn { kind: "claude-code", reason: format!("no frontend files ({})", files[0]), matched: files.into_iter().take(5).collect() };
    }
    let more = if front.len() > 1 { format!(" +{}", front.len() - 1) } else { String::new() };
    RouteTurn { kind: "agent-cli", reason: format!("matched {}{more}{}", front[0], if from_prompt { "" } else { " (recent changes)" }), matched: front.into_iter().take(5).collect() }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pats() -> Vec<String> {
        DEFAULT_FRONTEND_PATTERNS.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn globs() {
        assert!(glob_to_regex("**/*.tsx").is_match("App.tsx"));
        assert!(glob_to_regex("**/*.tsx").is_match("src/a/App.TSX"));
        assert!(glob_to_regex("src/renderer/**").is_match("src/renderer/x/y.ts"));
        assert!(!glob_to_regex("src/*.ts").is_match("src/a/b.ts"));
        assert!(glob_to_regex("a?.css").is_match("ab.css"));
    }

    #[test]
    fn mentions() {
        assert_eq!(mentioned_paths("fix @src/App.tsx and styles/main.css, then index.html."), vec!["src/App.tsx", "styles/main.css", "index.html"]);
        assert_eq!(mentioned_paths("bump to v1.2.3 e.g. now"), Vec::<String>::new());
        assert_eq!(mentioned_paths("look at ../secret.txt"), Vec::<String>::new());
        assert_eq!(mentioned_paths("a.ts b.ts"), vec!["a.ts", "b.ts"]);
    }

    #[test]
    fn routes() {
        assert_eq!(route_turn("restyle src/App.tsx", &mentioned_paths("restyle src/App.tsx"), &[], &pats()).kind, "agent-cli");
        let r = route_turn("fix a.tsx and main.ts", &["a.tsx".into(), "main.ts".into()], &[], &pats());
        assert_eq!((r.kind, r.reason.as_str()), ("claude-code", "mixed turn: main.ts is not frontend"));
        assert_eq!(route_turn("plan the database schema for a.tsx", &["a.tsx".into()], &[], &pats()).reason, "planning or architecture request");
        assert_eq!(route_turn("make it blue", &[], &[], &pats()).reason, "no files to match");
        let r = route_turn("make it blue", &[], &["a.css".into(), "b.css".into()], &pats());
        assert_eq!(r.reason, "matched a.css +1 (recent changes)");
    }
}
