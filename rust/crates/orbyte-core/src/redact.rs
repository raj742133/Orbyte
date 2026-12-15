//! Core redactor (SECURITY R8 / P2-7), ported from `src/main/redact.ts`: known token patterns plus the exact
//! values of registered secrets. Registered values live in memory only and are never persisted.
//! Lengths and offsets here are in bytes and always fall on UTF-8 character boundaries.
use once_cell::sync::Lazy;
use parking_lot::RwLock;
use regex::Regex;
use std::collections::BTreeSet;

pub const REDACTED: &str = "[REDACTED]";
const MIN_SECRET_LENGTH: usize = 8;
/// A held-back tail longer than this is released anyway; real keys and tokens are far shorter.
pub const MAX_HOLDBACK: usize = 16 * 1024;
/// Shorter prefixes of a registered secret are not pinned: they would stall ordinary output ending in one letter.
pub const MIN_PINNED_PREFIX: usize = 4;

static PATTERNS: Lazy<Vec<Regex>> = Lazy::new(|| {
    [
        r"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----",
        r"\bhf_[A-Za-z0-9]{30,}\b",
        r"\bsk-ant-[A-Za-z0-9_-]{20,}",
        r"\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}",
        r"\bgh[pousr]_[A-Za-z0-9]{30,}\b",
        r"\bgithub_pat_[A-Za-z0-9_]{40,}\b",
        r"\bAKIA[0-9A-Z]{16}\b",
        r"\bAIza[0-9A-Za-z_-]{35}\b",
        r"\bxox[abprs]-[A-Za-z0-9-]{10,}",
        r"\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}",
    ]
    .iter()
    .map(|p| Regex::new(p).expect("valid pattern"))
    .collect()
});
const PATTERN_STARTS: [&str; 10] = ["hf_", "sk-", "gh", "github_pat_", "AKIA", "AIza", "xox", "Bearer", "Basic", "-----BEGIN"];
static TAIL_RUN: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?:\b(?:Bearer|Basic)\s+)?[A-Za-z0-9._~+/=-]*$").unwrap());
static SCHEME: Lazy<Regex> = Lazy::new(|| Regex::new(r"^(?:Bearer|Basic)\s+").unwrap());

#[derive(Default)]
pub struct Redactor {
    secrets: RwLock<BTreeSet<String>>,
}

impl Redactor {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register(&self, value: &str) {
        if value.chars().count() >= MIN_SECRET_LENGTH {
            self.secrets.write().insert(value.to_string());
        }
    }

    /// [start, end) of every complete match in `text`.
    fn matches(&self, text: &str) -> Vec<(usize, usize)> {
        let mut out = vec![];
        for s in self.secrets.read().iter() {
            out.extend(text.match_indices(s.as_str()).map(|(i, m)| (i, i + m.len())));
        }
        for p in PATTERNS.iter() {
            out.extend(p.find_iter(text).map(|m| (m.start(), m.end())));
        }
        out
    }

    /// Byte length of the longest proper prefix of a registered secret that `text` ends with, if at least `min` chars.
    fn secret_tail(&self, text: &str, min_chars: usize) -> usize {
        let mut best = 0;
        for s in self.secrets.read().iter() {
            // Proper prefixes of s, longest first, on char boundaries.
            let mut ends: Vec<usize> = s.char_indices().map(|(i, _)| i).skip(1).collect();
            ends.reverse();
            for end in ends {
                let prefix = &s[..end];
                if prefix.chars().count() < min_chars.max(1) || prefix.len() <= best {
                    break;
                }
                if text.ends_with(prefix) {
                    best = prefix.len();
                    break;
                }
            }
        }
        best
    }

    /// For streamed output: the part of `holdback` that comes from registered secrets only.
    pub fn pinned(&self, text: &str) -> usize {
        self.secret_tail(text, MIN_PINNED_PREFIX)
    }

    /// For streamed output: how many trailing bytes of `text` to keep back until more arrives, because they may be
    /// the start of a secret. Emitting `&text[..text.len() - n]` never cuts a complete match.
    pub fn holdback(&self, text: &str) -> usize {
        let mut cut = text.len() - self.secret_tail(text, 1);
        let run = TAIL_RUN.find(text).map(|m| m.as_str()).unwrap_or("");
        let word = SCHEME.replace(run, "");
        if !run.is_empty() && (run != word || PATTERN_STARTS.iter().any(|p| word.starts_with(p) || p.starts_with(word.as_ref()))) {
            cut = cut.min(text.len() - run.len());
        }
        if let Some(begin) = text.rfind("-----BEGIN") {
            if !text[begin..].contains("-----END") {
                cut = cut.min(begin);
            }
        }
        let spans = self.matches(text);
        loop {
            let mut moved = false;
            for &(a, b) in &spans {
                if a < cut && b > cut {
                    cut = a;
                    moved = true;
                }
            }
            if !moved {
                break;
            }
        }
        let hold = text.len() - cut;
        if hold > MAX_HOLDBACK {
            0
        } else {
            hold
        }
    }

    pub fn redact(&self, text: &str) -> String {
        let mut out = text.to_string();
        let mut secrets: Vec<String> = self.secrets.read().iter().cloned().collect();
        secrets.sort_by_key(|s| std::cmp::Reverse(s.len())); // longest first: a secret containing another goes whole
        for s in secrets {
            out = out.replace(&s, REDACTED);
        }
        for p in PATTERNS.iter() {
            out = p
                .replace_all(&out, |c: &regex::Captures| match c.get(1) {
                    Some(scheme) => format!("{} {REDACTED}", scheme.as_str()),
                    None => REDACTED.to_string(),
                })
                .into_owned();
        }
        out
    }
}

/// Process-wide redactor used by the logger and the IPC router.
pub static REDACTOR: Lazy<Redactor> = Lazy::new(Redactor::new);

pub fn redact(text: &str) -> String {
    REDACTOR.redact(text)
}

pub fn log(level: &str, message: &str) {
    eprintln!("[orbyte] {level}: {}", redact(message));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_patterns_and_registered_values() {
        let r = Redactor::new();
        r.register("supersecretvalue");
        r.register("short");
        let out = r.redact("a ghp_abcdefghijklmnopqrstuvwxyz0123456789 b supersecretvalue c short Bearer abcdefghijklmnop1234");
        assert_eq!(out, "a [REDACTED] b [REDACTED] c short Bearer [REDACTED]");
    }

    #[test]
    fn private_key_blocks() {
        let r = Redactor::new();
        let t = "x -----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY----- y";
        assert_eq!(r.redact(t), "x [REDACTED] y");
    }

    #[test]
    fn holdback_keeps_possible_secret_starts() {
        let r = Redactor::new();
        r.register("my-secret-token");
        assert_eq!(r.holdback("hello my-sec"), "my-sec".len());
        assert_eq!(r.pinned("hello my-sec"), "my-sec".len());
        assert_eq!(r.pinned("hello my"), 0); // under MIN_PINNED_PREFIX
        assert_eq!(r.holdback("plain words. "), 0);
        assert_eq!(r.holdback("token ghp_abc"), "ghp_abc".len());
        assert_eq!(r.holdback("key -----BEGIN RSA"), "-----BEGIN RSA".len());
        // A complete match is never split.
        let t = "a ghp_abcdefghijklmnopqrstuvwxyz0123456789";
        let n = r.holdback(t);
        assert!(n == 0 || n >= "ghp_abcdefghijklmnopqrstuvwxyz0123456789".len());
    }

    #[test]
    fn unicode_is_safe() {
        let r = Redactor::new();
        r.register("пароль-секрет");
        assert_eq!(r.redact("x пароль-секрет y"), "x [REDACTED] y");
        let n = r.holdback("ok пароль");
        assert!("ok пароль".is_char_boundary("ok пароль".len() - n));
    }
}
