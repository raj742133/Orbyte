//! Small helpers shared by the modules of this crate (time, text clipping in characters, JSON payload access).
use serde_json::{Map, Value};

pub fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

pub fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

/// The first `n` characters (JS `slice(0, n)` for the text this crate handles).
pub fn take(s: &str, n: usize) -> String {
    match s.char_indices().nth(n) {
        Some((i, _)) => s[..i].to_string(),
        None => s.to_string(),
    }
}

/// The last `n` characters (JS `slice(-n)`).
pub fn take_last(s: &str, n: usize) -> String {
    let count = s.chars().count();
    if count <= n {
        return s.to_string();
    }
    s.chars().skip(count - n).collect()
}

/// Characters `from..to` (JS `slice(from, to)` with non-negative bounds).
pub fn slice_chars(s: &str, from: usize, to: usize) -> String {
    s.chars().skip(from).take(to.saturating_sub(from)).collect()
}

pub fn char_len(s: &str) -> usize {
    s.chars().count()
}

/// `s.length > n ? s.slice(0, n - 1) + '…' : s`
pub fn clip(s: &str, n: usize) -> String {
    if char_len(s) > n {
        format!("{}…", take(s, n.saturating_sub(1)))
    } else {
        s.to_string()
    }
}

/// Collapses whitespace runs to one space (JS `replace(/\s+/g, ' ')`).
pub fn squash_ws(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_ws = false;
    for c in s.chars() {
        if c.is_whitespace() {
            if !in_ws {
                out.push(' ');
            }
            in_ws = true;
        } else {
            out.push(c);
            in_ws = false;
        }
    }
    out
}

/// Parses a recorded payload; anything that is not an object becomes `{}`.
pub fn payload_of(json: &str) -> Map<String, Value> {
    match serde_json::from_str::<Value>(json) {
        Ok(Value::Object(m)) => m,
        _ => Map::new(),
    }
}

pub fn str_of<'a>(m: &'a Map<String, Value>, k: &str) -> Option<&'a str> {
    m.get(k).and_then(Value::as_str)
}

/// `/^Applied (.+)$/` on a summary.
pub fn after_prefix<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    s.strip_prefix(prefix).filter(|r| !r.is_empty() && !r.contains('\n'))
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::Digest;
    hex::encode(sha2::Sha256::digest(bytes))
}
