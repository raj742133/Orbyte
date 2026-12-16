//! Account quota cards: Antigravity (`providers/agy-usage.ts`) and Claude (`providers/claude-usage.ts`).
//!
//! Claude: UNOFFICIAL endpoint `https://api.anthropic.com/api/oauth/usage` with the sign-in Claude Code keeps in
//! `~/.claude/.credentials.json` (approved by the user on 2026-12-07: credential read + this endpoint). The token stays
//! in this module (never logged, never returned, never stored); only percentages and reset times leave. Replies are
//! cached for 5 minutes and the last good one is served on a failure. Display only.
use crate::http::Http;
use crate::tools::{Exec, Resolve};
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use regex::Regex;
use serde::Serialize;
use serde_json::Value;
use std::time::Duration;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QuotaWindow {
    pub used: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resets_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Quota {
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub five_hour: Option<QuotaWindow>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seven_day: Option<QuotaWindow>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

fn unavailable(msg: &str) -> Quota {
    Quota { available: false, message: Some(msg.into()), ..Default::default() }
}

static ISO: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?)?\s*(Z|z|[+-]\d{2}:?\d{2})?$").unwrap()
});

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = (if y >= 0 { y } else { y - 399 }) / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

/// `Date.parse` for ISO-8601 strings, in ms. A missing offset is read as UTC.
pub fn parse_iso_ms(s: &str) -> Option<i64> {
    let c = ISO.captures(s.trim())?;
    let n = |i: usize| c.get(i).map(|m| m.as_str().parse::<i64>().unwrap_or(0)).unwrap_or(0);
    let (y, mo, d, h, mi, se) = (n(1), n(2), n(3), n(4), n(5), n(6));
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) || h > 24 || mi > 59 || se > 59 {
        return None;
    }
    let ms = c.get(7).map(|m| format!("{:0<3}", m.as_str())[..3].parse::<i64>().unwrap_or(0)).unwrap_or(0);
    let mut t = ((days_from_civil(y, mo, d) * 24 + h) * 60 + mi) * 60_000 + se * 1000 + ms;
    if let Some(off) = c.get(8).map(|m| m.as_str()) {
        if off != "Z" && off != "z" {
            let sign = if off.starts_with('-') { -1 } else { 1 };
            let digits: String = off[1..].chars().filter(|c| c.is_ascii_digit()).collect();
            let oh: i64 = digits[..2].parse().ok()?;
            let om: i64 = digits[2..].parse().ok()?;
            t -= sign * (oh * 60 + om) * 60_000;
        }
    }
    Some(t)
}

fn reset_secs(v: Option<&Value>) -> Option<i64> {
    v.and_then(Value::as_str).and_then(parse_iso_ms).map(|t| t.div_euclid(1000))
}

fn finite(v: Option<&Value>) -> Option<f64> {
    v.and_then(Value::as_f64).filter(|f| f.is_finite())
}

/// Pick, per window, the group with the least remaining (the one that will run out first).
pub fn parse_agy_usage(stdout: &str) -> Quota {
    let Ok(root) = serde_json::from_str::<Value>(stdout) else {
        return unavailable("The Antigravity CLI did not return usage in a form Orbyte understands.");
    };
    let groups = root.pointer("/command/data/groups").and_then(Value::as_array).cloned().unwrap_or_default();
    let (mut five, mut week): (Option<QuotaWindow>, Option<QuotaWindow>) = (None, None);
    for g in &groups {
        for b in g.get("buckets").and_then(Value::as_array).into_iter().flatten() {
            if !b.is_object() {
                continue;
            }
            let w = b.get("window").and_then(Value::as_str);
            let Some(rem) = finite(b.get("remaining_fraction")) else { continue };
            let slot = match w {
                Some("5h") => &mut five,
                Some("weekly") => &mut week,
                _ => continue,
            };
            let win = QuotaWindow { used: (1.0 - rem).clamp(0.0, 1.0), resets_at: reset_secs(b.get("reset_time")) };
            if slot.as_ref().map(|c| win.used > c.used).unwrap_or(true) {
                *slot = Some(win);
            }
        }
    }
    if five.is_none() && week.is_none() {
        return unavailable("The Antigravity CLI reported no usage windows.");
    }
    Quota { available: true, five_hour: five, seven_day: week, message: None }
}

pub async fn read_agy_quota(resolve: &Resolve, exec: &dyn Exec) -> Quota {
    let Some(file) = resolve("agy") else { return unavailable("The Antigravity CLI (agy) was not found on PATH.") };
    match exec.exec(&file.to_string_lossy(), &["usage", "--json"], Duration::from_secs(20), 256 * 1024).await {
        Ok(r) if !r.timed_out && r.code == Some(0) => parse_agy_usage(&r.stdout),
        _ => unavailable("Antigravity usage could not be read. Is the CLI signed in?"),
    }
}

const URL_USAGE: &str = "https://api.anthropic.com/api/oauth/usage";
const TTL_MS: i64 = 5 * 60_000;

fn claude_window(v: Option<&Value>) -> Option<QuotaWindow> {
    let v = v.filter(|v| v.is_object())?;
    let u = finite(v.get("utilization"))?;
    Some(QuotaWindow { used: (u / 100.0).clamp(0.0, 1.0), resets_at: reset_secs(v.get("resets_at")) })
}

/// The endpoint reports utilization as 0..100 per window.
pub fn parse_claude_usage(body: &Value) -> Quota {
    let five = claude_window(body.get("five_hour"));
    let seven = claude_window(body.get("seven_day"));
    if five.is_none() && seven.is_none() {
        return unavailable("Claude did not report limits for this account (some plans do not).");
    }
    Quota { available: true, five_hour: five, seven_day: seven, message: None }
}

fn access_token(creds: Option<String>, now: i64) -> Option<String> {
    let o: Value = serde_json::from_str(&creds?).ok()?;
    let c = o.get("claudeAiOauth").filter(|c| c.is_object())?;
    let token = c.get("accessToken").and_then(Value::as_str).filter(|t| !t.is_empty())?;
    if let Some(exp) = c.get("expiresAt").and_then(Value::as_f64) {
        if exp <= now as f64 {
            return None; // expired: Claude Code refreshes it on its next run; Orbyte never does
        }
    }
    Some(token.to_string())
}

/// The 5-minute cache (one per app).
#[derive(Default)]
pub struct ClaudeUsage {
    cache: Mutex<Option<(i64, Quota)>>,
}

impl ClaudeUsage {
    pub fn reset(&self) {
        *self.cache.lock() = None;
    }

    pub async fn read(&self, creds: Option<String>, http: &dyn Http, now: i64) -> Quota {
        let cached = self.cache.lock().clone();
        if let Some((at, q)) = &cached {
            if now - at < TTL_MS {
                return q.clone();
            }
        }
        let stale = cached.map(|(_, q)| q).filter(|q| q.available);
        let Some(token) = access_token(creds, now) else {
            return stale.unwrap_or_else(|| unavailable("Claude Code is not signed in here, or its sign-in has expired. Run Claude once to refresh it."));
        };
        let auth = format!("Bearer {token}");
        let headers = [("Authorization", auth.as_str()), ("anthropic-beta", "oauth-2025-04-20"), ("Accept", "application/json"), ("User-Agent", "orbyte-ide")];
        match http.get(URL_USAGE, &headers, Duration::from_secs(15)).await {
            Ok(res) if res.ok() => match res.json() {
                Some(body) => {
                    let q = parse_claude_usage(&body);
                    *self.cache.lock() = Some((now, q.clone()));
                    q
                }
                None => stale.unwrap_or_else(|| unavailable("Claude limits could not be read (offline?).")),
            },
            Ok(res) => stale.unwrap_or_else(|| {
                unavailable(if res.status == 429 { "Claude limits are rate-limited right now; will retry." } else { "Claude limits are not available right now." })
            }),
            Err(_) => stale.unwrap_or_else(|| unavailable("Claude limits could not be read (offline?).")),
        }
    }
}

/// `~/.claude/.credentials.json`, or `None` when unreadable.
pub async fn read_claude_credentials() -> Option<String> {
    let home = orbyte_core::process::home_dir()?;
    tokio::fs::read_to_string(std::path::Path::new(&home).join(".claude").join(".credentials.json")).await.ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::HttpResponse;
    use crate::tools::ExecOut;
    use serde_json::json;
    use std::path::PathBuf;
    use std::sync::Arc;

    fn sample(groups: Value) -> String {
        json!({ "command": { "name": "usage", "data": { "groups": groups } } }).to_string()
    }
    fn bucket(w: &str, rem: f64, reset: &str) -> Value {
        json!({ "window": w, "remaining_fraction": rem, "reset_time": reset })
    }

    #[test]
    fn iso_parsing() {
        assert_eq!(parse_iso_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_iso_ms("2026-12-07T11:33:43Z"), Some(1_796_643_223_000));
        assert_eq!(parse_iso_ms("2026-12-07T12:33:43+01:00"), Some(1_796_643_223_000));
        assert_eq!(parse_iso_ms("2026-12-07T11:33:43.5Z"), Some(1_796_643_223_500));
        assert_eq!(parse_iso_ms("bad"), None);
    }

    #[test]
    fn agy_remaining_to_used() {
        let out = parse_agy_usage(&sample(json!([{ "name": "Gemini", "buckets": [bucket("weekly", 1.0, "2026-12-14T06:33:43Z"), bucket("5h", 0.75, "2026-12-07T11:33:43Z")] }])));
        assert_eq!(
            out,
            Quota {
                available: true,
                five_hour: Some(QuotaWindow { used: 0.25, resets_at: Some(parse_iso_ms("2026-12-07T11:33:43Z").unwrap() / 1000) }),
                seven_day: Some(QuotaWindow { used: 0.0, resets_at: Some(parse_iso_ms("2026-12-14T06:33:43Z").unwrap() / 1000) }),
                message: None
            }
        );
    }

    #[test]
    fn agy_keeps_most_used_group() {
        let out = parse_agy_usage(&sample(json!([{ "buckets": [bucket("5h", 0.9, "2026-12-07T11:00:00Z")] }, { "buckets": [bucket("5h", 0.2, "2026-12-07T10:00:00Z")] }])));
        assert!((out.five_hour.unwrap().used - 0.8).abs() < 1e-9);
    }

    #[test]
    fn agy_junk_unknown_and_clamped() {
        assert!(!parse_agy_usage("not json").available);
        assert!(!parse_agy_usage(&sample(json!([{ "buckets": [bucket("monthly", 0.5, "x")] }]))).available);
        let q = parse_agy_usage(&sample(json!([{ "buckets": [bucket("5h", 3.0, "bad")] }])));
        assert_eq!(serde_json::to_value(q).unwrap(), json!({ "available": true, "fiveHour": { "used": 0.0 } }));
    }

    struct FixedExec(i32, String, parking_lot::Mutex<Vec<String>>);
    #[async_trait::async_trait]
    impl Exec for FixedExec {
        async fn exec(&self, _f: &str, args: &[&str], _t: Duration, _m: usize) -> Result<ExecOut, String> {
            *self.2.lock() = args.iter().map(|s| s.to_string()).collect();
            Ok(ExecOut { code: Some(self.0), stdout: self.1.clone(), ..Default::default() })
        }
    }

    #[tokio::test]
    async fn agy_missing_or_failed_and_fixed_argv() {
        let none: Resolve = Arc::new(|_| None);
        let some: Resolve = Arc::new(|_| Some(PathBuf::from("C:/agy.exe")));
        let e = FixedExec(1, String::new(), Default::default());
        assert!(!read_agy_quota(&none, &e).await.available);
        assert!(!read_agy_quota(&some, &e).await.available);
        let ok = FixedExec(0, sample(json!([{ "buckets": [bucket("5h", 1.0, "2026-12-07T11:00:00Z")] }])), Default::default());
        assert!(read_agy_quota(&some, &ok).await.available);
        assert_eq!(*ok.2.lock(), vec!["usage", "--json"]);
    }

    fn creds(extra: Value) -> Option<String> {
        let mut o = json!({ "accessToken": "TEST-TOKEN", "expiresAt": 9e15 });
        for (k, v) in extra.as_object().unwrap() {
            o[k] = v.clone();
        }
        Some(json!({ "claudeAiOauth": o, "other": { "secret": "x" } }).to_string())
    }
    fn body() -> Value {
        json!({ "five_hour": { "utilization": 42, "resets_at": "2026-12-07T11:00:00Z" }, "seven_day": { "utilization": 7.5, "resets_at": "2026-12-14T06:00:00Z" } })
    }

    #[test]
    fn claude_parse() {
        let q = parse_claude_usage(&body());
        assert_eq!(q.five_hour.unwrap(), QuotaWindow { used: 0.42, resets_at: Some(parse_iso_ms("2026-12-07T11:00:00Z").unwrap() / 1000) });
        assert_eq!(q.seven_day.unwrap().used, 0.075);
        assert!(!parse_claude_usage(&json!({})).available);
        assert!(!parse_claude_usage(&json!("x")).available);
        assert_eq!(serde_json::to_value(parse_claude_usage(&json!({ "five_hour": { "utilization": 150 } }))).unwrap(), json!({ "available": true, "fiveHour": { "used": 1.0 } }));
    }

    struct Seq {
        calls: parking_lot::Mutex<Vec<(String, Vec<(String, String)>)>>,
        replies: parking_lot::Mutex<Vec<(u16, Value)>>,
    }
    #[async_trait::async_trait]
    impl Http for Seq {
        async fn get(&self, url: &str, h: &[(&str, &str)], _t: Duration) -> Result<HttpResponse, String> {
            self.calls.lock().push((url.into(), h.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect()));
            let mut r = self.replies.lock();
            let (s, b) = if r.len() > 1 { r.remove(0) } else { r[0].clone() };
            Ok(HttpResponse { status: s, body: b.to_string().into_bytes() })
        }
    }
    fn seq(replies: Vec<(u16, Value)>) -> Seq {
        Seq { calls: Default::default(), replies: parking_lot::Mutex::new(replies) }
    }

    #[tokio::test]
    async fn claude_bearer_only_to_endpoint_never_returned() {
        let u = ClaudeUsage::default();
        let h = seq(vec![(200, body())]);
        let out = u.read(creds(json!({})), &h, 1).await;
        let calls = h.calls.lock();
        assert_eq!(calls[0].0, "https://api.anthropic.com/api/oauth/usage");
        assert!(calls[0].1.contains(&("Authorization".into(), "Bearer TEST-TOKEN".into())));
        assert!(!serde_json::to_string(&out).unwrap().contains("TEST-TOKEN"));
        assert!(out.available);
    }

    #[tokio::test]
    async fn claude_no_call_without_sign_in() {
        let h = seq(vec![(200, json!({}))]);
        for c in [None, Some("not json".to_string()), creds(json!({ "expiresAt": 5 }))] {
            let u = ClaudeUsage::default();
            assert!(!u.read(c, &h, 1000).await.available);
        }
        assert!(h.calls.lock().is_empty());
    }

    #[tokio::test]
    async fn claude_cache_and_stale_on_429() {
        let u = ClaudeUsage::default();
        let h = seq(vec![(200, body()), (429, json!({}))]);
        let first = u.read(creds(json!({})), &h, 0).await;
        assert_eq!(u.read(creds(json!({})), &h, 60_000).await, first);
        assert_eq!(h.calls.lock().len(), 1);
        assert_eq!(u.read(creds(json!({})), &h, 400_000).await, first);
        assert_eq!(h.calls.lock().len(), 2);
        u.reset();
        let h2 = seq(vec![(429, json!({}))]);
        assert!(u.read(creds(json!({})), &h2, 0).await.message.unwrap().contains("rate-limited"));
    }
}
