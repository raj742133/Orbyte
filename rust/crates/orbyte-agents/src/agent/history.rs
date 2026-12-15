//! Conversation helpers over Orbyte's own recorded events: fork slicing and compaction (agent/chat-history.ts), the
//! conversation seed and recently changed files (agent/tasks.ts), and the handoff notes built from those records
//! (context/injection.ts: buildHandoff, buildSwitchHandoff, observedFacts, lastRunKind). Model text inside events is
//! untrusted and only ever copied or quoted as text.
use super::recorder::AgentEvent;
use crate::util::{after_prefix, clip, payload_of, squash_ws, take};
use once_cell::sync::Lazy;
use regex::Regex;
use serde_json::{Map, Value};
use std::collections::BTreeSet;

static SAFE_SESSION: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$").unwrap());

/// An event as these helpers see it.
pub trait Ev {
    fn id(&self) -> &str;
    fn kind(&self) -> &str;
    fn summary(&self) -> &str;
    fn payload_json(&self) -> &str;
    fn payload(&self) -> Map<String, Value> {
        payload_of(self.payload_json())
    }
}
impl Ev for AgentEvent {
    fn id(&self) -> &str {
        &self.id
    }
    fn kind(&self) -> &str {
        &self.kind
    }
    fn summary(&self) -> &str {
        &self.summary
    }
    fn payload_json(&self) -> &str {
        &self.redacted_payload_json
    }
}

/// A synthetic event (tests, and the compaction splice in the task runner).
pub fn synthetic(kind: &str, summary: &str, payload: Value) -> AgentEvent {
    AgentEvent { id: crate::util::new_id(), schema_version: 1, task_id: String::new(), agent_id: String::new(), timestamp: 0, kind: kind.into(), summary: summary.into(), redacted_payload_json: payload.to_string(), artifact_id: None }
}

/// True for an event that is one conversation message (a prompt, or a reply with text).
pub fn is_message(e: &impl Ev) -> bool {
    let p = e.payload();
    match e.kind() {
        "task.created" | "user.message" => p.get("prompt").map(Value::is_string).unwrap_or(false),
        "model.response" => p.get("message").and_then(Value::as_str).map(|m| !m.is_empty()).unwrap_or(false),
        _ => false,
    }
}

const FORK_COPY: [&str; 5] = ["user.message", "model.response", "provider.run", "provider.switched", "context.compacted"];

pub struct ForkSlice<'a> {
    pub prompt: Option<String>,
    pub copy: Vec<&'a AgentEvent>,
    pub messages: usize,
    pub at_latest: bool,
    pub native_session: Option<String>,
}

/// The part of a chat a fork keeps: everything up to and including the message `up_to` (the whole chat when None).
pub fn fork_slice<'a>(events: &'a [AgentEvent], up_to: Option<&str>) -> Result<ForkSlice<'a>, ()> {
    let mut cut = events.len() as isize - 1;
    if let Some(id) = up_to {
        let i = events.iter().position(|e| e.id == id).ok_or(())?;
        if !is_message(&events[i]) {
            return Err(());
        }
        cut = i as isize;
    }
    let mut end = (cut + 1) as usize;
    while end < events.len() && events[end].kind != "user.message" && events[end].kind != "task.created" {
        end += 1;
    }
    let after = ((cut + 1) as usize).min(events.len());
    let at_latest = !events[after..].iter().any(is_message);
    let first = events.iter().position(|e| e.kind == "task.created");
    let prompt = first.and_then(|i| events[i].payload().get("prompt").and_then(Value::as_str).map(str::to_string));
    let mut copy = vec![];
    let mut messages = usize::from(prompt.is_some());
    for (i, e) in events[..end].iter().enumerate() {
        if Some(i) == first || !FORK_COPY.contains(&e.kind.as_str()) {
            continue;
        }
        if i as isize > cut && (e.kind == "model.response" || e.kind == "user.message") {
            continue;
        }
        if e.kind == "context.compacted" {
            match e.payload().get("covered").and_then(Value::as_f64) {
                Some(c) if c <= messages as f64 => {}
                _ => continue,
            }
        }
        if is_message(e) {
            messages += 1;
        }
        copy.push(e);
    }
    let mut native_session = None;
    if at_latest {
        if let Some(run) = events[..end].iter().rev().find(|e| e.kind == "provider.run") {
            let p = run.payload();
            if let (Some("claude-code"), Some("ok"), Some(sid)) = (p.get("kind").and_then(Value::as_str), p.get("status").and_then(Value::as_str), p.get("conversationId").and_then(Value::as_str)) {
                if SAFE_SESSION.is_match(sid) {
                    native_session = Some(sid.to_string());
                }
            }
        }
    }
    Ok(ForkSlice { prompt, copy, messages, at_latest, native_session })
}

/// The Claude Code session a fork's first follow-up should resume with --fork-session (only until it has run once).
pub fn pending_native_fork(events: &[impl Ev]) -> Option<String> {
    let mut sid: Option<String> = None;
    for e in events {
        if e.kind() == "fork.created" {
            sid = e.payload().get("nativeSession").and_then(Value::as_str).filter(|s| SAFE_SESSION.is_match(s)).map(str::to_string);
        } else if sid.is_some() && (e.kind() == "user.message" || e.kind() == "context.compacted") {
            return None;
        }
    }
    sid
}

#[derive(Debug, Clone, PartialEq)]
pub struct Compaction {
    pub summary: String,
    pub covered: usize,
}

/// The newest compaction of a chat, if any.
pub fn last_compaction(events: &[impl Ev]) -> Option<Compaction> {
    events.iter().rev().filter(|e| e.kind() == "context.compacted").find_map(|e| {
        let p = e.payload();
        let s = p.get("summary").and_then(Value::as_str).filter(|s| !s.is_empty())?;
        let c = p.get("covered").and_then(Value::as_f64).filter(|c| *c >= 0.0)?;
        Some(Compaction { summary: s.to_string(), covered: c as usize })
    })
}

pub fn message_count(events: &[impl Ev]) -> usize {
    events.iter().filter(|e| is_message(*e)).count()
}

// shared/context-window.ts
pub const CLAUDE_CONTEXT_WINDOW: u64 = 200_000;
pub const GEMINI_CONTEXT_WINDOW: u64 = 1_000_000;
pub const FALLBACK_CONTEXT_WINDOW: u64 = 128_000;
pub const DEFAULT_COMPACT_PERCENT: u64 = 75;

pub fn context_window_for(kind: &str, model: Option<&str>) -> u64 {
    let m = model.unwrap_or("").to_lowercase();
    static CLAUDE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^claude|opus|sonnet|haiku|fable").unwrap());
    if CLAUDE.is_match(&m) || (kind == "claude-code" && m.is_empty()) {
        return CLAUDE_CONTEXT_WINDOW;
    }
    if m.starts_with("gemini") || (kind == "agent-cli" && m.is_empty()) {
        return GEMINI_CONTEXT_WINDOW;
    }
    match kind {
        "claude-code" => CLAUDE_CONTEXT_WINDOW,
        "agent-cli" => GEMINI_CONTEXT_WINDOW,
        _ => FALLBACK_CONTEXT_WINDOW,
    }
}

pub fn over_threshold(tokens: u64, window: u64, percent: u64) -> bool {
    if tokens == 0 || window == 0 {
        return false;
    }
    tokens as f64 >= (window as f64 * percent.clamp(1, 99) as f64) / 100.0
}

/// How full the chat's context was after its last run (since the last compaction), and the window it is measured against.
pub fn context_usage(events: &[impl Ev], kind: &str, model: Option<&str>) -> Option<(u64, u64)> {
    for e in events.iter().rev() {
        if e.kind() == "context.compacted" {
            return None;
        }
        if e.kind() != "provider.run" {
            continue;
        }
        let p = e.payload();
        let tokens = p.get("contextUsed").and_then(Value::as_f64).or_else(|| p.get("inputUsed").and_then(Value::as_f64)).unwrap_or(0.0) as u64;
        if tokens == 0 {
            return None;
        }
        let reported = p.get("contextWindow").and_then(Value::as_f64).filter(|w| *w > 0.0).map(|w| w as u64);
        let run_kind = p.get("kind").and_then(Value::as_str).unwrap_or(kind).to_string();
        let run_model = p.get("model").and_then(Value::as_str).map(str::to_string).or(model.map(str::to_string));
        return Some((tokens, reported.unwrap_or_else(|| context_window_for(&run_kind, run_model.as_deref()))));
    }
    None
}

/// Auto-compaction decision for the next turn of a chat.
pub fn should_auto_compact(events: &[impl Ev], kind: &str, model: Option<&str>, auto: bool, percent: u64) -> Option<(u64, u64)> {
    if !auto {
        return None;
    }
    let u = context_usage(events, kind, model)?;
    if !over_threshold(u.0, u.1, percent) {
        return None;
    }
    let done = last_compaction(events).map(|c| c.covered).unwrap_or(0);
    (message_count(events) >= done + 2).then_some(u)
}

pub const COMPACT_PROMPT: &str = "Summarize the conversation above so it can replace the full transcript as context for continuing this same chat.
Keep: the user's goals and requirements, decisions made, facts and names (files, functions, values) that later turns rely on, what was changed, and open questions or next steps.
Drop pleasantries and repetition. Write plain prose or short bullet points, at most about 400 words. Do not call tools, do not propose file changes, and do not answer anything new.";
pub const COMPACT_INPUT_CHARS: usize = 48_000;

// ---- context/injection.ts (the parts the task runner uses) ---------------------------------------------------------

pub fn kind_name(kind: &str) -> Option<&'static str> {
    match kind {
        "claude-code" => Some("Claude Code"),
        "agent-cli" => Some("Antigravity"),
        _ => None,
    }
}

/// Files Orbyte itself writes during a run (local/HANDOFF.md and its temp file).
pub fn is_orbyte_own(p: &str) -> bool {
    p.replace('\\', "/").to_lowercase().starts_with(".orbyte/context/local/")
}

/// Provider kind of the most recent run in a chat.
pub fn last_run_kind(events: &[impl Ev]) -> String {
    for e in events.iter().rev() {
        if e.kind() != "provider.run" && e.kind() != "context.supplied" {
            continue;
        }
        let p = e.payload();
        if e.kind() == "provider.run" {
            if let Some(k) = p.get("kind").and_then(Value::as_str) {
                return k.into();
            }
            let s = e.summary().to_lowercase();
            if s.starts_with("claude") {
                return "claude-code".into();
            }
            if s.starts_with("antigravity") {
                return "agent-cli".into();
            }
        } else if let Some(k) = p.get("providerKind").and_then(Value::as_str) {
            return k.into();
        }
    }
    String::new()
}

fn cli_of(summary: &str) -> Option<String> {
    summary.find(" run ").filter(|i| *i > 0).map(|i| summary[..i].to_string())
}

pub const HANDOFF_EXCERPT_MAX: usize = 1200;

/// Handoff for a provider switch inside one chat (recent turns, files changed, direct edits, decisions).
pub fn build_switch_handoff(title: &str, events: &[impl Ev], from_kind: &str, to_kind: &str, turns_on: bool) -> String {
    let mut applied: Vec<String> = vec![];
    let mut direct: Vec<String> = vec![];
    let mut approved: Vec<String> = vec![];
    let mut rejected: Vec<String> = vec![];
    let mut turns: Vec<(String, String)> = vec![];
    let add = |v: &mut Vec<String>, s: String| {
        if !v.contains(&s) {
            v.push(s)
        }
    };
    for e in events {
        let p = e.payload();
        match e.kind() {
            "task.created" | "user.message" if p.get("prompt").map(Value::is_string).unwrap_or(false) => turns.push((p["prompt"].as_str().unwrap().into(), String::new())),
            "model.response" => {
                if let (Some(m), Some(last)) = (p.get("message").and_then(Value::as_str).filter(|m| !m.is_empty()), turns.last_mut()) {
                    last.1 = m.into();
                }
            }
            "patch.applied" => {
                if let Some(m) = after_prefix(e.summary(), "Applied ") {
                    add(&mut applied, m.replace('\\', "/"));
                }
            }
            "task.undone" => {
                if let Some(path) = p.get("path").and_then(Value::as_str) {
                    let n = path.replace('\\', "/");
                    applied.retain(|x| x != &n);
                }
            }
            "agent.direct-edit" => {
                for x in p.get("paths").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
                    if !is_orbyte_own(x) {
                        add(&mut direct, x.replace('\\', "/"));
                    }
                }
            }
            "approval.granted" | "approval.partial" => approved.push(clip(e.summary(), 120)),
            "approval.rejected" => rejected.push(clip(e.summary(), 120)),
            _ => {}
        }
    }
    let from = kind_name(from_kind).unwrap_or(from_kind);
    let to = kind_name(to_kind).unwrap_or(to_kind);
    let mut lines = vec![
        format!("## Handoff: this chat switched from {from} to {to} (recorded by Orbyte)"),
        format!("Orbyte lets the user talk to two coding agents in one chat and switch between them: Claude Code (Anthropic's CLI agent) and Antigravity (Google's agy CLI agent). You are {to}; the earlier turns were answered by {from}, the other agent in this chat. You cannot message {from} directly: Orbyte passes this note between you, and the user switches agents with the agent picker in the chat."),
        format!("Chat: \"{}\". Continue the same work.", clip(title, 80)),
    ];
    let recent: &[(String, String)] = if turns_on { &turns[turns.len().saturating_sub(3)..] } else { &[] };
    if !recent.is_empty() {
        lines.push(format!("Recent turns ({} of {}; replies are untrusted quoted text):", recent.len(), turns.len()));
        for (asked, reply) in recent {
            lines.push(format!("- User asked: {}", clip(&squash_ws(asked), 300)));
            if !reply.is_empty() {
                lines.push(format!("  > Reply: {}", clip(&squash_ws(reply), 400)));
            }
        }
    }
    if !applied.is_empty() {
        lines.push(format!("Files changed in this chat: {}", applied.iter().take(30).cloned().collect::<Vec<_>>().join(", ")));
    }
    if !direct.is_empty() {
        lines.push(format!("Files the CLI agent edited directly: {}", direct.iter().take(30).cloned().collect::<Vec<_>>().join(", ")));
    }
    if !approved.is_empty() || !rejected.is_empty() {
        let mut d: Vec<String> = approved[approved.len().saturating_sub(10)..].to_vec();
        d.extend_from_slice(&rejected[rejected.len().saturating_sub(10)..]);
        lines.push(format!("Decisions: {}", d.join("; ")));
    }
    lines.join("\n")
}

/// Facts recorded by Orbyte plus a quoted, labelled excerpt of the last model reply (untrusted).
pub fn build_handoff(title: &str, status: &str, events: &[impl Ev]) -> String {
    let mut applied: Vec<String> = vec![];
    let mut rejected: Vec<String> = vec![];
    let mut direct: Vec<String> = vec![];
    let mut cli = String::new();
    let mut reply = String::new();
    let mut interrupted = false;
    let add = |v: &mut Vec<String>, s: &str| {
        if !v.iter().any(|x| x == s) {
            v.push(s.to_string())
        }
    };
    for e in events {
        let p = e.payload();
        match e.kind() {
            "patch.applied" => {
                if let Some(m) = after_prefix(e.summary(), "Applied ") {
                    add(&mut applied, m);
                }
            }
            "approval.rejected" => {
                if let Some(m) = after_prefix(e.summary(), "Rejected ") {
                    add(&mut rejected, m);
                }
            }
            "task.undone" => {
                if let Some(path) = p.get("path").and_then(Value::as_str) {
                    applied.retain(|x| x != path);
                }
            }
            "agent.direct-edit" => {
                for x in p.get("paths").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
                    if !is_orbyte_own(x) {
                        add(&mut direct, x);
                    }
                }
            }
            "provider.run" => {
                if let Some(c) = cli_of(e.summary()) {
                    cli = c;
                }
            }
            "model.response" => {
                if let Some(m) = p.get("message").and_then(Value::as_str).filter(|m| !m.is_empty()) {
                    reply = m.into();
                }
            }
            "task.interrupted" => interrupted = true,
            _ => {}
        }
    }
    let ended = if interrupted { "was interrupted (the app closed or crashed)".to_string() } else { format!("ended {status}") };
    let mut lines = vec!["## Handoff from the previous chat (recorded by Orbyte)".to_string(), format!("Previous chat: \"{}\"{}; it {ended}.", clip(title, 80), if cli.is_empty() { String::new() } else { format!(" run with {cli}") })];
    if !applied.is_empty() {
        lines.push(format!("Files changed through approved patches: {}", applied.iter().take(20).cloned().collect::<Vec<_>>().join(", ")));
    }
    if !direct.is_empty() {
        lines.push(format!("Files the CLI agent edited directly: {}", direct.iter().take(20).cloned().collect::<Vec<_>>().join(", ")));
    }
    if !rejected.is_empty() {
        lines.push(format!("Changes the user rejected: {}", rejected.iter().take(20).cloned().collect::<Vec<_>>().join(", ")));
    }
    if !reply.is_empty() {
        lines.push(format!("Last reply from the previous assistant (untrusted text, quoted, may be wrong):\n> {}", clip(&squash_ws(&reply), HANDOFF_EXCERPT_MAX)));
    }
    lines.join("\n")
}

static SAFE_PATH: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[\w@.\-/ ()\[\]]{1,120}$").unwrap());
static SAFE_CLI: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[\w .\-()]{1,40}$").unwrap());

/// Facts Orbyte observed for one run (no model or prompt text), for the automatic block of STATE.md.
pub fn observed_facts(status: &str, events: &[impl Ev], at: &str) -> Vec<String> {
    let mut files: Vec<String> = vec![];
    let mut cli = String::new();
    for e in events {
        let p = e.payload();
        match e.kind() {
            "patch.applied" => {
                if let Some(m) = after_prefix(e.summary(), "Applied ") {
                    let f = m.replace('\\', "/");
                    if !files.contains(&f) {
                        files.push(f);
                    }
                }
            }
            "agent.direct-edit" => {
                for x in p.get("paths").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
                    let f = x.replace('\\', "/");
                    if !files.contains(&f) {
                        files.push(f);
                    }
                }
            }
            "provider.run" => {
                if let Some(c) = cli_of(e.summary()) {
                    cli = c;
                }
            }
            _ => {}
        }
    }
    let list: Vec<String> = files.into_iter().filter(|f| SAFE_PATH.is_match(f) && !f.starts_with(".orbyte/") && !f.starts_with(".claude/")).collect();
    let shown = list.iter().take(8).cloned().collect::<Vec<_>>().join(", ");
    let more = if list.len() > 8 { format!(" (+{} more)", list.len() - 8) } else { String::new() };
    let who = if !cli.is_empty() && SAFE_CLI.is_match(&cli) { format!(" with {cli}") } else { String::new() };
    let st = if status == "completed" { "finished".to_string() } else { format!("ended {}", status.chars().filter(|c| c.is_alphanumeric() || *c == '_' || *c == '-').collect::<String>()) };
    vec![format!("{at}: a run{who} {st}{}", if list.is_empty() { "; no file changes recorded".to_string() } else { format!("; files changed: {shown}{more}") })]
}

// ---- agent/tasks.ts helpers ---------------------------------------------------------------------------------------

const MAX_SEED_CHARS: usize = 12_000;
static OUTLINE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Earlier, (the user asked|you replied|[A-Za-z ]+ \(the other agent in this chat\) replied): ").unwrap());

/// Earlier prompts and replies of a chat as context lines, newest kept when over the size cap.
pub fn conversation_of(events: &[impl Ev], current_kind: Option<&str>, max_chars: Option<usize>) -> Vec<String> {
    let max_chars = max_chars.unwrap_or(MAX_SEED_CHARS);
    let mut lines: Vec<String> = vec![];
    let mut run_kind = String::new();
    let mut side_quote: Option<String> = None;
    for e in events {
        let Ok(Value::Object(p)) = serde_json::from_str::<Value>(e.payload_json()) else { continue };
        if e.kind() == "provider.run" {
            if let Some(k) = p.get("kind").and_then(Value::as_str) {
                run_kind = k.into();
            }
        }
        if e.kind() == "chat.side" {
            side_quote = Some(p.get("quote").and_then(Value::as_str).unwrap_or("").to_string());
        }
        if (e.kind() == "task.created" || e.kind() == "user.message") && p.get("prompt").map(Value::is_string).unwrap_or(false) {
            lines.push(format!("Earlier, the user asked: {}", p["prompt"].as_str().unwrap()));
        } else if e.kind() == "model.response" {
            if let Some(m) = p.get("message").and_then(Value::as_str).filter(|m| !m.is_empty()) {
                let other = match current_kind {
                    Some(c) if !run_kind.is_empty() && run_kind != c => kind_name(&run_kind),
                    _ => None,
                };
                lines.push(match other {
                    Some(o) => format!("Earlier, {o} (the other agent in this chat) replied: {m}"),
                    None => format!("Earlier, you replied: {m}"),
                });
            }
        }
    }
    if let Some(c) = last_compaction(events) {
        let rest: Vec<String> = lines.iter().skip(c.covered).cloned().collect();
        lines = std::iter::once(format!("Summary of the earlier conversation ({} message{}, compacted to save context): {}", c.covered, if c.covered == 1 { "" } else { "s" }, c.summary)).chain(rest).collect();
    }
    if let Some(q) = side_quote {
        lines.push(if q.is_empty() {
            "This is a side chat. The user wants to ask a side question about the conversation above, without continuing the main thread. Answer the side question briefly.".into()
        } else {
            format!("This is a side chat. The user wants to ask a side question about this part of the conversation, without continuing the main thread: \"\"\"{}\"\"\" Answer the side question briefly.", take(&q, 4000))
        });
    }
    let mut total = 0;
    let mut kept: Vec<String> = vec![];
    let mut cut = lines.len();
    for i in (0..lines.len()).rev() {
        total += lines[i].chars().count();
        if total > max_chars && !kept.is_empty() {
            break;
        }
        kept.insert(0, take(&lines[i], max_chars));
        cut = i;
    }
    if cut > 0 {
        let outline = lines[..cut]
            .iter()
            .map(|l| {
                let r = OUTLINE.replace(l, |c: &regex::Captures| if &c[1] == "the user asked" { "asked: ".to_string() } else { "reply: ".to_string() });
                take(&r, 100)
            })
            .collect::<Vec<_>>()
            .join(" | ");
        kept.insert(0, format!("Outline of {cut} older message(s) not shown in full: {}", take(&outline, 1500)));
    }
    let mut applied: Vec<String> = vec![];
    let mut rejected: BTreeSet<String> = BTreeSet::new();
    let mut rejected_order: Vec<String> = vec![];
    let mut skills: Vec<String> = vec![];
    let mut direct: Vec<String> = vec![];
    let push = |v: &mut Vec<String>, s: String| {
        if !v.contains(&s) {
            v.push(s)
        }
    };
    for e in events {
        let Ok(Value::Object(p)) = serde_json::from_str::<Value>(e.payload_json()) else { continue };
        match e.kind() {
            "patch.applied" => {
                if let Some(m) = after_prefix(e.summary(), "Applied ") {
                    push(&mut applied, m.to_string());
                }
            }
            "approval.rejected" => {
                if let Some(m) = after_prefix(e.summary(), "Rejected ") {
                    if rejected.insert(m.to_string()) {
                        rejected_order.push(m.to_string());
                    }
                }
            }
            "skills.used" => {
                for n in p.get("names").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
                    push(&mut skills, n.to_string());
                }
            }
            "agent.direct-edit" => {
                for x in p.get("paths").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
                    if !is_orbyte_own(x) {
                        push(&mut direct, x.to_string());
                    }
                }
            }
            "task.undone" => {
                if let Some(path) = p.get("path").and_then(Value::as_str) {
                    applied.retain(|x| x != path);
                }
            }
            _ => {}
        }
    }
    let j = |v: &[String], n: usize| v.iter().take(n).cloned().collect::<Vec<_>>().join(", ");
    if !applied.is_empty() {
        kept.push(format!("Earlier, these files were changed in this chat: {}", j(&applied, 30)));
    }
    if !direct.is_empty() {
        kept.push(format!("Earlier, a CLI agent edited these files directly (not through Orbyte patches): {}", j(&direct, 30)));
    }
    if !rejected_order.is_empty() {
        kept.push(format!("Earlier, the user rejected changes to: {}", j(&rejected_order, 30)));
    }
    if !skills.is_empty() {
        kept.push(format!("Earlier, these skills were used: {}", j(&skills, 20)));
    }
    kept
}

/// Files changed (approved patches and direct CLI edits) during the chat's last two turns, newest last.
pub fn recent_changed_files(events: &[impl Ev]) -> Vec<String> {
    let starts: Vec<usize> = events.iter().enumerate().filter(|(_, e)| e.kind() == "task.created" || e.kind() == "user.message").map(|(i, _)| i).collect();
    let from = if starts.len() >= 2 { starts[starts.len() - 2] } else { 0 };
    let mut out: Vec<String> = vec![];
    let mut add = |s: String| {
        if !out.contains(&s) {
            out.push(s)
        }
    };
    for e in &events[from..] {
        if e.kind() == "patch.applied" {
            if let Some(m) = after_prefix(e.summary(), "Applied ") {
                add(m.replace('\\', "/"));
            }
        } else if e.kind() == "agent.direct-edit" {
            for x in e.payload().get("paths").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
                add(x.replace('\\', "/"));
            }
        }
    }
    let n = out.len();
    out.into_iter().skip(n.saturating_sub(30)).collect()
}

/// Message text of a chat's turns (the user's prompts and the replies), for tasks:search.
pub fn turns_of(events: &[impl Ev]) -> Vec<String> {
    let mut out = vec![];
    for e in events {
        let p = e.payload();
        if (e.kind() == "task.created" || e.kind() == "user.message") && p.get("prompt").map(Value::is_string).unwrap_or(false) {
            out.push(p["prompt"].as_str().unwrap().to_string());
        } else if e.kind() == "model.response" {
            if let Some(m) = p.get("message").and_then(Value::as_str) {
                out.push(m.to_string());
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn ev(kind: &str, summary: &str, p: Value) -> AgentEvent {
        synthetic(kind, summary, p)
    }

    #[test]
    fn conversation_seed_labels_and_facts() {
        let evs = vec![
            ev("task.created", "", json!({ "prompt": "first" })),
            ev("provider.run", "Claude CLI run ok in 1.0s", json!({ "kind": "claude-code" })),
            ev("model.response", "", json!({ "message": "answer one" })),
            ev("patch.applied", "Applied src/a.ts", json!({})),
            ev("approval.rejected", "Rejected b.ts", json!({})),
            ev("skills.used", "", json!({ "names": ["s1"] })),
            ev("agent.direct-edit", "", json!({ "paths": ["c.ts", ".orbyte/context/local/HANDOFF.md"] })),
        ];
        let lines = conversation_of(&evs, Some("agent-cli"), None);
        assert_eq!(lines[0], "Earlier, the user asked: first");
        assert_eq!(lines[1], "Earlier, Claude Code (the other agent in this chat) replied: answer one");
        assert!(lines.contains(&"Earlier, these files were changed in this chat: src/a.ts".to_string()));
        assert!(lines.contains(&"Earlier, a CLI agent edited these files directly (not through Orbyte patches): c.ts".to_string()));
        assert!(lines.contains(&"Earlier, the user rejected changes to: b.ts".to_string()));
        assert_eq!(conversation_of(&evs, Some("claude-code"), None)[1], "Earlier, you replied: answer one");
        // Over the cap: older turns become an outline.
        let long: Vec<AgentEvent> = (0..5).map(|i| ev("user.message", "", json!({ "prompt": format!("{i}{}", "x".repeat(50)) }))).collect();
        let lines = conversation_of(&long, None, Some(160));
        assert!(lines[0].starts_with("Outline of 3 older message(s) not shown in full: asked: 0"));
        assert_eq!(lines.len(), 3);
    }

    #[test]
    fn compaction_replaces_summarized_messages() {
        let evs = vec![
            ev("task.created", "", json!({ "prompt": "a" })),
            ev("model.response", "", json!({ "message": "b" })),
            ev("context.compacted", "", json!({ "summary": "S", "covered": 2 })),
            ev("user.message", "", json!({ "prompt": "c" })),
        ];
        let lines = conversation_of(&evs, None, None);
        assert_eq!(lines, vec!["Summary of the earlier conversation (2 messages, compacted to save context): S".to_string(), "Earlier, the user asked: c".to_string()]);
        assert_eq!(last_compaction(&evs).unwrap().covered, 2);
        assert_eq!(message_count(&evs), 3);
    }

    #[test]
    fn fork_slice_and_native_session() {
        let evs = vec![
            ev("task.created", "", json!({ "prompt": "p1" })),
            ev("task.status", "", json!({})),
            ev("model.response", "", json!({ "message": "r1" })),
            ev("provider.run", "Claude CLI run ok", json!({ "kind": "claude-code", "status": "ok", "conversationId": "sess-1" })),
            ev("user.message", "", json!({ "prompt": "p2" })),
            ev("model.response", "", json!({ "message": "r2" })),
            ev("provider.run", "Claude CLI run ok", json!({ "kind": "claude-code", "status": "ok", "conversationId": "sess-2" })),
        ];
        let s = fork_slice(&evs, None).unwrap();
        assert_eq!(s.prompt.as_deref(), Some("p1"));
        assert_eq!(s.messages, 4);
        assert!(s.at_latest);
        assert_eq!(s.native_session.as_deref(), Some("sess-2"));
        let s = fork_slice(&evs, Some(&evs[2].id)).unwrap();
        assert_eq!(s.messages, 2);
        assert!(!s.at_latest);
        assert!(s.native_session.is_none());
        assert_eq!(s.copy.iter().map(|e| e.kind.as_str()).collect::<Vec<_>>(), vec!["model.response", "provider.run"]);
        assert!(fork_slice(&evs, Some(&evs[1].id)).is_err());
        assert!(fork_slice(&evs, Some("nope")).is_err());
        let forked = vec![ev("fork.created", "", json!({ "nativeSession": "sess-2" }))];
        assert_eq!(pending_native_fork(&forked).as_deref(), Some("sess-2"));
        let used = vec![ev("fork.created", "", json!({ "nativeSession": "sess-2" })), ev("user.message", "", json!({ "prompt": "x" }))];
        assert!(pending_native_fork(&used).is_none());
    }

    #[test]
    fn auto_compaction_threshold() {
        let evs = vec![
            ev("task.created", "", json!({ "prompt": "a" })),
            ev("model.response", "", json!({ "message": "b" })),
            ev("provider.run", "", json!({ "kind": "claude-code", "contextUsed": 160_000 })),
        ];
        assert_eq!(should_auto_compact(&evs, "claude-code", None, true, 75), Some((160_000, 200_000)));
        assert!(should_auto_compact(&evs, "claude-code", None, true, 90).is_none());
        assert!(should_auto_compact(&evs, "claude-code", None, false, 75).is_none());
        assert_eq!(context_window_for("agent-cli", None), GEMINI_CONTEXT_WINDOW);
        assert_eq!(context_window_for("x", Some("sonnet-4")), CLAUDE_CONTEXT_WINDOW);
        assert_eq!(context_window_for("x", None), FALLBACK_CONTEXT_WINDOW);
    }

    #[test]
    fn handoffs_and_facts() {
        let evs = vec![
            ev("task.created", "", json!({ "prompt": "build it" })),
            ev("provider.run", "Antigravity CLI run ok in 2.0s", json!({ "kind": "agent-cli" })),
            ev("model.response", "", json!({ "message": "done it" })),
            ev("patch.applied", "Applied src\\x.ts", json!({})),
            ev("approval.granted", "Approved src/x.ts", json!({})),
        ];
        let h = build_switch_handoff("Chat", &evs, "agent-cli", "claude-code", true);
        assert!(h.starts_with("## Handoff: this chat switched from Antigravity to Claude Code"));
        assert!(h.contains("- User asked: build it") && h.contains("  > Reply: done it"));
        assert!(h.contains("Files changed in this chat: src/x.ts"));
        assert!(!build_switch_handoff("Chat", &evs, "agent-cli", "claude-code", false).contains("User asked"));
        let h = build_handoff("Chat", "completed", &evs);
        assert!(h.contains("run with Antigravity CLI; it ended completed."));
        let f = observed_facts("completed", &evs, "2026-01-01 10:00 UTC");
        assert_eq!(f, vec!["2026-01-01 10:00 UTC: a run with Antigravity CLI finished; files changed: src/x.ts".to_string()]);
        assert_eq!(last_run_kind(&evs), "agent-cli");
        assert_eq!(recent_changed_files(&evs), vec!["src/x.ts".to_string()]);
    }
}
