//! Copilot extension: one inline suggestion at the cursor, asked of the user's Claude Code provider (Alt+\). The code
//! around the cursor (bounded) is sent to that provider; nothing else. The reply is plain text shown as a ghost
//! suggestion. One request per project at a time: a newer request cancels the older one.
use crate::{clip_chars, validation};
use once_cell::sync::Lazy;
use orbyte_core::{AppResult, CancellationToken, Ctx, Empty, ModelRequest, Perm, Router, Services};
use parking_lot::Mutex;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

pub const BEFORE_CHARS: usize = 6000;
pub const AFTER_CHARS: usize = 2000;
const TIMEOUT: Duration = Duration::from_secs(60);

fn tail_chars(s: &str, n: usize) -> &str {
    let count = s.chars().count();
    if count <= n {
        return s;
    }
    let skip = count - n;
    let idx = s.char_indices().nth(skip).map(|x| x.0).unwrap_or(s.len());
    &s[idx..]
}

pub fn build_completion_prompt(path: &str, before: &str, after: &str) -> String {
    [
        "You are an inline code completion engine. Continue the code at <CURSOR>.".to_string(),
        "Reply with ONLY the text to insert at <CURSOR>: no explanation, no markdown fences, no repetition of the code before or after.".into(),
        "Keep it short: finish the current statement or block (at most about 15 lines). If nothing useful fits, reply with an empty message.".into(),
        "Do not use any tools.".into(),
        String::new(),
        format!("File: {path}"),
        "```".into(),
        format!("{}<CURSOR>{}", tail_chars(before, BEFORE_CHARS), clip_chars(after, AFTER_CHARS)),
        "```".into(),
    ]
    .join("\n")
}

static FENCE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^\s*```[\w-]*\n((?s:.*?))\n?```\s*$").unwrap());

/// The model's reply as insertable text: fences and a repeated prefix removed, bounded.
pub fn clean_completion(reply: &str, before: &str) -> String {
    let mut t = reply.to_string();
    if let Some(m) = FENCE.captures(&t) {
        t = m[1].to_string();
    }
    t = t.replace("<CURSOR>", "");
    let last_line = &before[before.rfind('\n').map(|i| i + 1).unwrap_or(0)..];
    if !last_line.trim().is_empty() && t.starts_with(last_line) {
        t = t[last_line.len()..].to_string();
    }
    clip_chars(t.trim_end(), 4000)
}

#[derive(Debug, Serialize, PartialEq)]
pub struct Completion {
    pub text: String,
    pub cancelled: bool,
}

#[derive(Default)]
struct Active {
    seq: u64,
    token: Option<CancellationToken>,
}

fn completers(services: &Services) -> Arc<Mutex<HashMap<String, Active>>> {
    services.singleton("ai:completers", || Mutex::new(HashMap::new()))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CompleteReq {
    path: String,
    before: String,
    after: String,
}

pub async fn complete(ctx: &Ctx, path: &str, before: &str, after: &str, timeout: Duration) -> AppResult<Completion> {
    let token = CancellationToken::new();
    let seq = {
        let map = completers(&ctx.services);
        let mut m = map.lock();
        let a = m.entry(ctx.project_id.clone()).or_default();
        if let Some(old) = a.token.take() {
            old.cancel();
        }
        a.seq += 1;
        a.token = Some(token.clone());
        a.seq
    };
    let t2 = token.clone();
    let timer = tokio::spawn(async move {
        tokio::time::sleep(timeout).await;
        t2.cancel();
    });
    let result = async {
        let p = crate::providers(&ctx.services)
            .into_iter()
            .find(|p| p.kind == "claude-code" && p.enabled)
            .ok_or_else(|| validation("Inline suggestions need a Claude Code provider that is turned on (Settings > Agents)"))?;
        let root = ctx.services.root(&ctx.project_id).ok_or_else(|| validation("Open a project folder first"))?;
        if token.is_cancelled() {
            return Ok(Completion { text: String::new(), cancelled: true }); // a newer request replaced this one
        }
        let req = ModelRequest { provider: Some(p.id), prompt: build_completion_prompt(path, before, after), cwd: Some(root), isolated: true, model: None };
        let reply = ctx.services.models().complete(req, token.clone()).await;
        if token.is_cancelled() {
            return Ok(Completion { text: String::new(), cancelled: true });
        }
        Ok(Completion { text: clean_completion(&reply?, before), cancelled: false })
    }
    .await;
    timer.abort();
    let map = completers(&ctx.services);
    let mut m = map.lock();
    if let Some(a) = m.get_mut(&ctx.project_id) {
        if a.seq == seq {
            a.token = None;
        }
    }
    result
}

pub fn register(r: &mut Router) {
    r.add("ai:complete", Perm::Write, |ctx: Ctx, req: CompleteReq| async move {
        if req.path.chars().count() > 1024 || req.before.chars().count() > 200_000 || req.after.chars().count() > 200_000 {
            return Err(validation("Invalid request"));
        }
        complete(&ctx, &req.path, &req.before, &req.after, TIMEOUT).await
    });
    r.add("ai:completeCancel", Perm::Write, |ctx: Ctx, _: Empty| async move {
        let map = completers(&ctx.services);
        let mut m = map.lock();
        let had = match m.get_mut(&ctx.project_id).and_then(|a| a.token.take()) {
            Some(t) => {
                t.cancel();
                true
            }
            None => false,
        };
        Ok(serde_json::json!({ "cancelled": had }))
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::*;
    use serde_json::{json, Value};

    #[test]
    fn prompt_is_bounded_and_marks_the_cursor() {
        let before = "x".repeat(10_000);
        let p = build_completion_prompt("a.ts", &before, &"y".repeat(5000));
        assert!(p.contains(&format!("{}<CURSOR>{}\n```", "x".repeat(BEFORE_CHARS), "y".repeat(AFTER_CHARS))));
        assert!(!p.contains(&"x".repeat(BEFORE_CHARS + 1)));
    }

    #[test]
    fn cleans_replies() {
        assert_eq!(clean_completion("```ts\nreturn 1;\n```", "f() {\n  "), "return 1;");
        assert_eq!(clean_completion("const a = 1;", "x\nconst a"), " = 1;");
        assert_eq!(clean_completion("a<CURSOR>b  \n\n", ""), "ab");
        assert_eq!(clean_completion(&"z".repeat(5000), "").chars().count(), 4000);
    }

    #[tokio::test]
    async fn completes_through_the_router_and_newer_requests_cancel_older() {
        let r = Arc::new(router());
        let s = Services::for_tests();
        let req = json!({ "path": "a.ts", "before": "let a", "after": "" });
        assert_eq!(r.dispatch(&s, "ai:complete", true, req.clone()).await["code"], "VALIDATION");
        add_provider(&s, "p1", "Claude", "claude-code");
        let d = tempdir();
        s.set_root("default", Some(canon(d.path())));
        let fake = FakeModels::new(|_| Ok("let a = 2;".into()));
        s.set_models(fake.clone());
        let v = r.dispatch(&s, "ai:complete", true, req.clone()).await;
        assert_eq!(v["data"], json!({ "text": " = 2;", "cancelled": false }));
        assert!(fake.calls.lock()[0].isolated);

        s.set_models(FakeModels::slow(5000, |_| Ok("late".into())));
        let (r2, s2, q2) = (r.clone(), s.clone(), req.clone());
        let first = tokio::spawn(async move { r2.dispatch(&s2, "ai:complete", true, q2).await });
        tokio::time::sleep(Duration::from_millis(200)).await;
        s.set_models(FakeModels::new(|_| Ok("b".into())));
        let second = r.dispatch(&s, "ai:complete", true, req).await;
        assert_eq!(second["data"]["text"], "b");
        assert_eq!(first.await.unwrap()["data"], json!({ "text": "", "cancelled": true }));
        assert_eq!(r.dispatch(&s, "ai:completeCancel", true, Value::Null).await["data"]["cancelled"], false);
    }
}
