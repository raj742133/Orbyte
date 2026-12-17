//! Usage over time from the Flight Recorder: every `provider.run` event carries the agent kind, status, duration and,
//! when the CLI reported them, input and output tokens. This only counts what was recorded on this PC; it is not a bill.
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Debug, Default, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Tally {
    pub runs: u64,
    pub failed: u64,
    pub input_tokens: f64,
    pub output_tokens: f64,
    pub duration_ms: i64,
}

impl Tally {
    fn add(&mut self, p: &Value) {
        self.runs += 1;
        if p.get("status").and_then(Value::as_str).is_some_and(|s| s != "ok") {
            self.failed += 1;
        }
        self.input_tokens += p.get("inputUsed").and_then(Value::as_f64).unwrap_or(0.0);
        self.output_tokens += p.get("outputUsed").and_then(Value::as_f64).unwrap_or(0.0);
        self.duration_ms += p.get("durationMs").and_then(Value::as_i64).unwrap_or(0).max(0);
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Day {
    /// UTC date, YYYY-MM-DD.
    pub day: String,
    pub total: Tally,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct History {
    pub days: Vec<Day>,
    pub total: Tally,
    /// "claude-code", "agent-cli" or "other".
    pub by_agent: BTreeMap<String, Tally>,
}

const DAY_MS: i64 = 86_400_000;

/// UTC calendar date of a millisecond time.
pub fn day_of(ms: i64) -> String {
    let days = ms.div_euclid(DAY_MS);
    // Civil-from-days (Howard Hinnant), valid for the whole i64 range we use.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    format!("{:04}-{:02}-{:02}", if m <= 2 { y + 1 } else { y }, m, d)
}

/// One entry per day for the last `days` days (oldest first, empty days included), plus totals per agent.
/// `only` keeps the rows of one workspace (a project); None counts every project.
pub fn summarize(rows: &[(String, i64, Value)], only: Option<&str>, days: u32, now: i64) -> History {
    let days = days.clamp(1, 90) as i64;
    let first = now.div_euclid(DAY_MS) - (days - 1);
    let mut per_day: Vec<Day> = (0..days).map(|i| Day { day: day_of((first + i) * DAY_MS), total: Tally::default() }).collect();
    let mut total = Tally::default();
    let mut by_agent: BTreeMap<String, Tally> = BTreeMap::new();
    for (ws, at, p) in rows {
        if only.is_some_and(|o| o != ws) {
            continue;
        }
        let idx = at.div_euclid(DAY_MS) - first;
        if !(0..days).contains(&idx) {
            continue;
        }
        per_day[idx as usize].total.add(p);
        total.add(p);
        let kind = match p.get("kind").and_then(Value::as_str) {
            Some(k @ ("claude-code" | "agent-cli")) => k.to_string(),
            _ => "other".to_string(),
        };
        by_agent.entry(kind).or_default().add(p);
    }
    History { days: per_day, total, by_agent }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn dates() {
        assert_eq!(day_of(0), "1970-01-01");
        assert_eq!(day_of(1_797_465_600_000), "2026-12-17");
        assert_eq!(day_of(951_782_400_000), "2000-02-29");
    }

    #[test]
    fn sums_per_day_and_agent_for_one_project() {
        let now = 1_797_465_600_000 + 3_600_000; // 2026-12-17 01:00 UTC
        let run = |k: &str, st: &str, i: f64, o: f64| json!({ "kind": k, "status": st, "inputUsed": i, "outputUsed": o, "durationMs": 1000 });
        let rows = vec![
            ("a".to_string(), now, run("claude-code", "ok", 100.0, 10.0)),
            ("a".to_string(), now - DAY_MS, run("agent-cli", "error", 50.0, 5.0)),
            ("b".to_string(), now, run("claude-code", "ok", 999.0, 9.0)),
            ("a".to_string(), now - 40 * DAY_MS, run("claude-code", "ok", 7.0, 7.0)),
        ];
        let h = summarize(&rows, Some("a"), 7, now);
        assert_eq!(h.days.len(), 7);
        assert_eq!(h.days[6].day, "2026-12-17");
        assert_eq!(h.days[6].total.runs, 1);
        assert_eq!(h.days[5].total.failed, 1);
        assert_eq!(h.total.runs, 2);
        assert_eq!(h.total.input_tokens, 150.0);
        assert_eq!(h.by_agent["claude-code"].output_tokens, 10.0);
        assert_eq!(h.by_agent["agent-cli"].runs, 1);
        assert_eq!(summarize(&rows, None, 7, now).total.runs, 3);
    }
}
