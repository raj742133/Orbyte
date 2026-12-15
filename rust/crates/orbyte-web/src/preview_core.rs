//! Pure helpers for Live Preview (port of `preview-core.ts`): find the dev server's URL, verify who listens on the
//! port, keep bounded diagnostics. Dev-server output and page output are untrusted text.
use crate::browser_policy::{host_with_port, hostname, origin as url_origin};
use once_cell::sync::Lazy;
use regex::Regex;
use serde::Serialize;
use std::collections::{HashSet, VecDeque};
use url::Url;

static ANSI: Lazy<Regex> = Lazy::new(|| Regex::new(r"\x1b\[[0-9;?]*[ -/]*[@-~]").unwrap());
static LOCAL_URL: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)(https?)://(localhost|127\.0\.0\.1|\[::1\]):(\d{2,5})").unwrap());

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalTarget {
    pub origin: String,
    pub host: String,
    pub port: u16,
}

pub fn strip_ansi(s: &str) -> String {
    ANSI.replace_all(s, "").into_owned()
}

/// The first loopback http(s) origin printed on a line, or None. Only localhost, 127.0.0.1 and [::1] qualify.
pub fn extract_local_target(line: &str) -> Option<LocalTarget> {
    let clean = strip_ansi(line);
    // JS: /(https?):\/\/(...):(\d{2,5})(?![\d])/ — the first match not followed by another digit.
    for m in LOCAL_URL.captures_iter(&clean) {
        let end = m.get(0).unwrap().end();
        if clean[end..].chars().next().map(|c| c.is_ascii_digit()).unwrap_or(false) {
            continue;
        }
        let port: u32 = m[3].parse().ok()?;
        if !(1..=65535).contains(&port) {
            return None;
        }
        let host = m[2].to_lowercase();
        return Some(LocalTarget { origin: format!("{}://{host}:{port}", m[1].to_lowercase()), host, port: port as u16 });
    }
    None
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Listener {
    pub address: String,
    pub port: u16,
    pub pid: u32,
}

/// Listening TCP sockets from Windows `netstat -ano -p TCP` output.
pub fn parse_netstat(out: &str) -> Vec<Listener> {
    static RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^\s*TCP\s+(\S+):(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$").unwrap());
    out.lines()
        .filter_map(|l| {
            let m = RE.captures(l)?;
            let addr = m[1].trim_start_matches('[').trim_end_matches(']').to_string();
            Some(Listener { address: addr, port: m[2].parse().ok()?, pid: m[3].parse().ok()? })
        })
        .collect()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Ownership {
    Ok { exposed: bool },
    No { reason: String },
}

/// The preview may load a port only when a listener on it belongs to the spawned process tree.
pub fn check_ownership(listeners: &[Listener], port: u16, tree: &HashSet<u32>) -> Ownership {
    let on_port: Vec<_> = listeners.iter().filter(|l| l.port == port).collect();
    if on_port.is_empty() {
        return Ownership::No { reason: format!("Nothing is listening on port {port} yet") };
    }
    let mine: Vec<_> = on_port.iter().filter(|l| tree.contains(&l.pid)).collect();
    if mine.is_empty() {
        return Ownership::No { reason: format!("Port {port} is held by a process Orbyte did not start") };
    }
    Ownership::Ok { exposed: mine.iter().any(|l| l.address != "127.0.0.1" && l.address != "::1") }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum DiagKind {
    Console,
    Error,
    LoadFailed,
    Crashed,
    Server,
    Blocked,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Diag {
    pub at: f64,
    pub kind: DiagKind,
    pub text: String,
}

/// Fixed-size ring of redacted, length-capped entries.
pub struct DiagBuffer {
    items: VecDeque<Diag>,
    dropped: u64,
    max: usize,
    max_text: usize,
    redact: fn(&str) -> String,
}

pub fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0)
}

impl DiagBuffer {
    pub fn new(redact: fn(&str) -> String, max: usize, max_text: usize) -> Self {
        Self { items: VecDeque::new(), dropped: 0, max, max_text, redact }
    }
    pub fn push(&mut self, kind: DiagKind, text: &str) {
        let t: String = (self.redact)(&strip_ansi(text)).chars().take(self.max_text).collect();
        self.items.push_back(Diag { at: now_ms(), kind, text: t });
        if self.items.len() > self.max {
            self.items.pop_front();
            self.dropped += 1;
        }
    }
    pub fn snapshot(&self) -> (Vec<Diag>, u64) {
        (self.items.iter().cloned().collect(), self.dropped)
    }
    pub fn clear(&mut self) {
        self.items.clear();
        self.dropped = 0;
    }
}

/// True for a request URL the isolated preview may load: its own origin (http/ws), or inline data/blob.
pub fn is_allowed_request(url: &str, origin: &str) -> bool {
    static INLINE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^(data|blob|about|devtools):").unwrap());
    if INLINE.is_match(url) {
        return true;
    }
    match Url::parse(url) {
        Ok(u) => {
            let scheme = match u.scheme() {
                "ws" => "http",
                "wss" => "https",
                s => s,
            };
            format!("{scheme}://{}", host_with_port(&u)).eq_ignore_ascii_case(origin)
        }
        Err(_) => false,
    }
}

pub const MAX_TABS: usize = 8;
pub const ZOOM_MIN: f64 = 0.5;
pub const ZOOM_MAX: f64 = 3.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ZoomAction {
    In,
    Out,
    Reset,
}

/// Next zoom factor: 10% steps, clamped, rounded so repeated steps do not drift.
pub fn next_zoom(current: f64, action: ZoomAction) -> f64 {
    let d = match action {
        ZoomAction::Reset => return 1.0,
        ZoomAction::In => 0.1,
        ZoomAction::Out => -0.1,
    };
    let n = ((current + d) * 10.0).round() / 10.0;
    n.clamp(ZOOM_MIN, ZOOM_MAX)
}

/// The path+query+hash of a tab URL, to re-open the same page after the dev server (and its port) restarts.
pub fn saved_path(url: &str, origin: &str) -> Option<String> {
    let u = resolve_address(url, origin).ok()?;
    let u = Url::parse(&u).ok()?;
    Some(path_query_hash(&u))
}

pub(crate) fn path_query_hash(u: &Url) -> String {
    let mut s = u.path().to_string();
    if let Some(q) = u.query() {
        s.push('?');
        s.push_str(q);
    }
    if let Some(f) = u.fragment() {
        s.push('#');
        s.push_str(f);
    }
    s
}

/// The address bar accepts only a page on the already-verified dev-server origin: an absolute URL with exactly that
/// origin or a path ("/x", "?q", "#h") resolved against it.
pub fn resolve_address(input: &str, origin: &str) -> Result<String, String> {
    let text = input.trim();
    if text.is_empty() {
        return Err("Enter a URL or a path on the dev server.".into());
    }
    if text.chars().count() > 2048 {
        return Err("That address is too long.".into());
    }
    let parsed = if text.starts_with(['/', '?', '#']) { Url::parse(origin).and_then(|b| b.join(text)) } else { Url::parse(text) };
    let Ok(u) = parsed else {
        return Err(format!("Not a valid address. Use a path like /about or a full {origin} URL."));
    };
    if u.scheme() != "http" && u.scheme() != "https" {
        return Err("Only http and https pages on the dev server can be opened.".into());
    }
    if !u.username().is_empty() || u.password().is_some() {
        return Err("Addresses with a username or password are not allowed.".into());
    }
    if !format!("{}://{}", u.scheme(), host_with_port(&u)).eq_ignore_ascii_case(origin) {
        return Err(format!("Only pages on {origin} can be opened in the preview."));
    }
    Ok(u.to_string())
}

/// A user-typed server to attach to: http(s) on localhost, 127.0.0.1 or [::1], any port, no credentials.
pub fn parse_loopback_origin(input: &str) -> Result<(LocalTarget, String), String> {
    static HAS_SCHEME: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^[a-z][a-z0-9+.-]*://").unwrap());
    let mut text = input.trim().to_string();
    if text.is_empty() {
        return Err("Enter a localhost address, for example localhost:5173.".into());
    }
    if text.chars().count() > 2048 {
        return Err("That address is too long.".into());
    }
    if !HAS_SCHEME.is_match(&text) {
        text = format!("http://{text}");
    }
    let Ok(u) = Url::parse(&text) else {
        return Err("Not a valid address. Use something like localhost:5173.".into());
    };
    if u.scheme() != "http" && u.scheme() != "https" {
        return Err("Only http and https addresses can be opened.".into());
    }
    if !u.username().is_empty() || u.password().is_some() {
        return Err("Addresses with a username or password are not allowed.".into());
    }
    let host = hostname(&u);
    if !["localhost", "127.0.0.1", "[::1]"].contains(&host.as_str()) {
        return Err("Only this computer (localhost, 127.0.0.1 or [::1]) can be opened here.".into());
    }
    let port = u.port_or_known_default().unwrap_or(80);
    Ok((LocalTarget { origin: url_origin(&u), host, port }, u.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_local_targets() {
        for (line, o) in [
            ("  ➜  Local:   http://localhost:5173/", "http://localhost:5173"),
            ("\u{1b}[32mhttp://127.0.0.1:3000\u{1b}[0m ready", "http://127.0.0.1:3000"),
            ("listening on https://[::1]:8443/x", "https://[::1]:8443"),
            ("HTTP://LOCALHOST:80", "http://localhost:80"),
        ] {
            assert_eq!(extract_local_target(line).map(|t| t.origin).as_deref(), Some(o), "{line}");
        }
        for line in ["Network: http://192.168.1.5:5173/", "http://evil.example:80", "http://localhost.evil.com:5173", "http://localhost:0", "http://localhost:99999", "no url here"] {
            assert_eq!(extract_local_target(line), None, "{line}");
        }
    }

    const NETSTAT: &str = "  Proto  Local Address          Foreign Address        State           PID\r\n  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       100\r\n  TCP    0.0.0.0:3000           0.0.0.0:0              LISTENING       200\r\n  TCP    [::1]:4000             [::]:0                 LISTENING       300\r\n  TCP    127.0.0.1:5173         127.0.0.1:50000        ESTABLISHED     100";

    #[test]
    fn port_ownership() {
        let l = parse_netstat(NETSTAT);
        assert_eq!(
            l,
            vec![
                Listener { address: "127.0.0.1".into(), port: 5173, pid: 100 },
                Listener { address: "0.0.0.0".into(), port: 3000, pid: 200 },
                Listener { address: "::1".into(), port: 4000, pid: 300 },
            ]
        );
        let set = |v: &[u32]| v.iter().copied().collect::<HashSet<_>>();
        assert_eq!(check_ownership(&l, 5173, &set(&[100])), Ownership::Ok { exposed: false });
        assert_eq!(check_ownership(&l, 3000, &set(&[200])), Ownership::Ok { exposed: true });
        assert!(matches!(check_ownership(&l, 5173, &set(&[999])), Ownership::No { reason } if reason.contains("did not start")));
        assert!(matches!(check_ownership(&l, 9999, &set(&[100])), Ownership::No { .. }));
    }

    #[test]
    fn diagnostics_buffer() {
        fn red(s: &str) -> String {
            s.replace("SECRET", "[r]")
        }
        let mut b = DiagBuffer::new(red, 3, 10);
        for i in 0..5 {
            b.push(DiagKind::Console, &format!("m{i} SECRET"));
        }
        let (items, dropped) = b.snapshot();
        assert_eq!(items.len(), 3);
        assert_eq!(dropped, 2);
        assert_eq!(items.iter().map(|d| d.text.as_str()).collect::<Vec<_>>(), vec!["m2 [r]", "m3 [r]", "m4 [r]"]);
        b.push(DiagKind::Server, &"x".repeat(100));
        assert_eq!(b.snapshot().0.last().unwrap().text.len(), 10);
        b.clear();
        assert_eq!(b.snapshot(), (vec![], 0));
    }

    #[test]
    fn allowed_requests() {
        let o = "http://localhost:5173";
        for u in ["http://localhost:5173/a.js", "ws://localhost:5173/", "data:text/plain,x", "devtools://devtools/bundled/devtools_app.html", "blob:http://localhost:5173/1"] {
            assert!(is_allowed_request(u, o), "{u}");
        }
        for u in ["http://localhost:5174/", "http://evil.example/", "https://localhost:5173/", "file:///C:/x", "app://orbyte/", "garbage"] {
            assert!(!is_allowed_request(u, o), "{u}");
        }
    }

    #[test]
    fn resolves_addresses_on_the_origin_only() {
        let o = "http://localhost:5173";
        for (i, u) in [
            ("/about", "http://localhost:5173/about"),
            ("?q=1", "http://localhost:5173/?q=1"),
            ("#top", "http://localhost:5173/#top"),
            ("  http://localhost:5173/x/y?z=1  ", "http://localhost:5173/x/y?z=1"),
            ("HTTP://LOCALHOST:5173/A", "http://localhost:5173/A"),
        ] {
            assert_eq!(resolve_address(i, o), Ok(u.to_string()), "{i}");
        }
        let long = format!("http://localhost:5173/{}", "a".repeat(2100));
        for i in ["", "   ", "http://localhost:3000/", "http://127.0.0.1:5173/", "https://localhost:5173/", "https://evil.example/", "http://localhost:5173@evil.example/", "http://user:pw@localhost:5173/", "javascript:alert(1)", "file:///C:/Windows/win.ini", "data:text/html,hi", "localhost:5173/x", "//evil.example/x", "about", long.as_str()] {
            let r = resolve_address(i, o);
            assert!(matches!(&r, Err(m) if m.len() > 5), "{i}: {r:?}");
        }
        assert!(MAX_TABS > 1);
    }

    #[test]
    fn zoom_steps() {
        let mut z = 1.0;
        for _ in 0..7 {
            z = next_zoom(z, ZoomAction::In);
        }
        assert_eq!(z, 1.7);
        for _ in 0..3 {
            z = next_zoom(z, ZoomAction::Out);
        }
        assert_eq!(z, 1.4);
        assert_eq!(next_zoom(0.5, ZoomAction::Out), 0.5);
        assert_eq!(next_zoom(3.0, ZoomAction::In), 3.0);
        assert_eq!(next_zoom(2.3, ZoomAction::Reset), 1.0);
    }

    #[test]
    fn saved_paths() {
        let o = "http://localhost:5173";
        assert_eq!(saved_path("http://localhost:5173/a/b?x=1#h", o).as_deref(), Some("/a/b?x=1#h"));
        assert_eq!(saved_path("http://localhost:3000/a", o), None);
        assert_eq!(saved_path("https://evil.example/", o), None);
        assert_eq!(saved_path("", o), None);
    }

    #[test]
    fn loopback_origins() {
        for (i, o) in [("localhost:5173", "http://localhost:5173"), ("http://127.0.0.1:8080/x?y=1", "http://127.0.0.1:8080"), ("[::1]:3000", "http://[::1]:3000"), ("https://localhost", "https://localhost")] {
            assert_eq!(parse_loopback_origin(i).map(|r| r.0.origin), Ok(o.to_string()), "{i}");
        }
        for i in ["", "example.com", "http://192.168.1.2:3000", "http://localhost.evil.com", "file:///etc/passwd", "ftp://localhost", "http://u:p@localhost:1", "javascript:alert(1)"] {
            assert!(parse_loopback_origin(i).is_err(), "{i}");
        }
    }
}
