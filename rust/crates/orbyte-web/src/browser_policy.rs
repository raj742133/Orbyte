//! Pure rules for the Browser tab (port of `browser-policy.ts` and the pure parts of `browser.ts`). The tab is a
//! normal browser for the user's own use, but still a window onto untrusted pages: web addresses only, no embedded
//! credentials, nothing but copy-to-clipboard granted.
use once_cell::sync::Lazy;
use regex::Regex;
use url::Url;

const SEARCH: &str = "https://www.google.com/search?q=";
const LOOPBACK: [&str; 3] = ["localhost", "127.0.0.1", "[::1]"];

/// JS `URL.hostname` (IPv6 in brackets).
pub(crate) fn hostname(u: &Url) -> String {
    match u.host() {
        Some(url::Host::Ipv6(a)) => format!("[{a}]"),
        Some(h) => h.to_string(),
        None => String::new(),
    }
}

/// JS `URL.origin` for http(s)/ws(s) URLs (`scheme://host[:port]`, default ports dropped).
pub(crate) fn origin(u: &Url) -> String {
    match u.port() {
        Some(p) => format!("{}://{}:{p}", u.scheme(), hostname(u)),
        None => format!("{}://{}", u.scheme(), hostname(u)),
    }
}

/// JS `URL.host` (hostname plus a non-default port).
pub(crate) fn host_with_port(u: &Url) -> String {
    match u.port() {
        Some(p) => format!("{}:{p}", hostname(u)),
        None => hostname(u),
    }
}

pub(crate) fn is_loopback_host(h: &str) -> bool {
    LOOPBACK.contains(&h)
}

/// Is this URL one a browser tab may load? http(s) only, and never with a user name or password in it.
pub fn is_web_url(raw: &str) -> bool {
    match Url::parse(raw) {
        Ok(u) => (u.scheme() == "http" || u.scheme() == "https") && u.username().is_empty() && u.password().is_none(),
        Err(_) => false,
    }
}

/// Sub-frames may also be blank documents (ad and player shells use them); anything else follows the main-frame rule.
pub fn is_allowed_frame_url(raw: &str) -> bool {
    raw == "about:blank" || raw == "about:srcdoc" || is_web_url(raw)
}

/// Same as JS `encodeURIComponent`.
pub fn encode_uri_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

static SCHEME: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^[a-z][a-z0-9+.-]*:").unwrap());
static HOST_PORT: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[^\s/]+:\d+(/|$)").unwrap());
static DOTTED: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[^\s/?#]+\.[^\s/?#]{2,}").unwrap());
static LOCAL: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^(localhost|\[::1\])([:/?#]|$)").unwrap());
static IPV4: Lazy<Regex> = Lazy::new(|| Regex::new(r"^\d{1,3}(\.\d{1,3}){3}([:/?#]|$)").unwrap());
static PORT_SUFFIX: Lazy<Regex> = Lazy::new(|| Regex::new(r":\d+$").unwrap());

/// Turns what was typed in the address bar into a URL: a full address, a host name, or a web search.
pub fn resolve_address(input: &str) -> Result<String, String> {
    let text = input.trim();
    if text.is_empty() {
        return Err("Type an address or something to search for.".into());
    }
    if SCHEME.is_match(text) && !HOST_PORT.is_match(text) {
        // A scheme was typed. Only web addresses are allowed (not javascript:, file:, data:, view-source: ...).
        return if is_web_url(text) {
            Ok(Url::parse(text).map(|u| u.to_string()).unwrap_or_default())
        } else {
            Err("Only http and https addresses are allowed, without a user name or password.".into())
        };
    }
    let host_like = !text.chars().any(char::is_whitespace) && (DOTTED.is_match(text) || LOCAL.is_match(text) || IPV4.is_match(text));
    if host_like {
        let first = text.split(['/', '?', '#']).next().unwrap_or("");
        let host = PORT_SUFFIX.replace(first, "").to_lowercase();
        let url = format!("{}://{text}", if is_loopback_host(&host) { "http" } else { "https" });
        return if is_web_url(&url) { Ok(Url::parse(&url).map(|u| u.to_string()).unwrap_or_default()) } else { Err("That is not a valid web address.".into()) };
    }
    Ok(format!("{SEARCH}{}", encode_uri_component(text)))
}

/// The only permission a web page gets: putting text on the clipboard.
pub fn permission_allowed(permission: &str) -> bool {
    permission == "clipboard-sanitized-write"
}

/// A Chrome user agent without app tokens, so sites serve their normal pages.
pub fn browser_user_agent(chrome_version: &str, platform: &str) -> String {
    let os = match platform {
        "darwin" | "macos" => "Macintosh; Intel Mac OS X 10_15_7",
        "linux" => "X11; Linux x86_64",
        _ => "Windows NT 10.0; Win64; x64",
    };
    let major = chrome_version.split('.').next().unwrap_or("0");
    format!("Mozilla/5.0 ({os}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{major}.0.0.0 Safari/537.36")
}

/// Short text for the tab strip when a page has no title yet.
pub fn tab_label(title: &str, url: &str) -> String {
    let t = title.trim();
    if !t.is_empty() {
        return t.to_string();
    }
    match Url::parse(url) {
        Ok(u) => {
            let h = hostname(&u);
            if h.is_empty() {
                url.to_string()
            } else {
                h
            }
        }
        Err(_) => url.to_string(),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BrowserKeyAction {
    New,
    Close,
    Reload,
    Back,
    Forward,
    Next,
    Prev,
    Address,
    Private,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct KeyInput {
    pub key_down: bool,
    pub key: String,
    pub control: bool,
    pub meta: bool,
    pub alt: bool,
    pub shift: bool,
}

/// Keys pressed while a web page has focus.
pub fn browser_key(i: &KeyInput, mac: bool) -> Option<BrowserKeyAction> {
    use BrowserKeyAction::*;
    if !i.key_down {
        return None;
    }
    let m = if mac { i.meta } else { i.control };
    let k = if i.key.chars().count() == 1 { i.key.to_lowercase() } else { i.key.clone() };
    if k == "F5" && !m {
        return Some(Reload);
    }
    if i.alt && !m && k == "ArrowLeft" {
        return Some(Back);
    }
    if i.alt && !m && k == "ArrowRight" {
        return Some(Forward);
    }
    if !m || i.alt {
        return None;
    }
    if k == "Tab" || k == "PageDown" || k == "PageUp" {
        return Some(if (k == "Tab" && i.shift) || k == "PageUp" { Prev } else { Next });
    }
    if k == "n" && i.shift {
        return Some(Private);
    }
    if i.shift {
        return None;
    }
    match k.as_str() {
        "t" => Some(New),
        "w" => Some(Close),
        "r" => Some(Reload),
        "l" => Some(Address),
        _ => None,
    }
}

/// Size of a popup window from window.open's features string, clamped to a sensible range.
pub fn popup_size(features: &str) -> (u32, u32) {
    let get = |k: &str| -> Option<u32> {
        let re = Regex::new(&format!(r"(?i)(?:^|[,\s]){k}\s*=\s*(\d{{2,5}})")).ok()?;
        re.captures(features).and_then(|c| c[1].parse().ok())
    };
    let clamp = |n: Option<u32>, lo: u32, hi: u32, d: u32| n.map(|n| n.clamp(lo, hi)).unwrap_or(d);
    (clamp(get("width"), 320, 1000, 500), clamp(get("height"), 360, 900, 640))
}

/// Open popup windows per tab; a page that keeps opening more gets tabs instead.
pub const MAX_POPUPS_PER_TAB: usize = 3;

/// Favicons reach the renderer only as small image data URLs (its CSP allows data: images, never remote ones).
pub const MAX_FAVICON_BYTES: usize = 48 * 1024;
static FAVICON_TYPES: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^image/(png|x-icon|vnd\.microsoft\.icon|svg\+xml|gif|jpeg|webp)$").unwrap());

pub fn favicon_data_url(content_type: &str, bytes: &[u8]) -> Option<String> {
    use base64::Engine;
    let t = content_type.split(';').next().unwrap_or("").trim().to_lowercase();
    if !FAVICON_TYPES.is_match(&t) || bytes.is_empty() || bytes.len() > MAX_FAVICON_BYTES {
        return None;
    }
    Some(format!("data:{t};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes)))
}

/// Small built-in ad/tracker block list (host suffixes). Requests to these hosts are cancelled in every profile.
pub const AD_HOSTS: [&str; 20] = [
    "doubleclick.net", "googlesyndication.com", "googleadservices.com", "adservice.google.com", "google-analytics.com", "googletagservices.com", "adnxs.com", "criteo.com",
    "taboola.com", "outbrain.com", "amazon-adsystem.com", "scorecardresearch.com", "moatads.com", "pubmatic.com", "rubiconproject.com", "adsrvr.org", "quantserve.com", "zedo.com",
    "hotjar.com", "facebook.net",
];

pub fn is_ad_host(host: &str) -> bool {
    let h = host.to_lowercase();
    let h = h.strip_suffix('.').unwrap_or(&h);
    AD_HOSTS.iter().any(|d| h == *d || h.ends_with(&format!(".{d}")))
}

/// Request filter of Browser-tab profiles: everything except listed ad hosts.
pub fn browser_request_allowed(raw: &str) -> bool {
    match Url::parse(raw) {
        Ok(u) if u.scheme() == "http" || u.scheme() == "https" => !is_ad_host(&hostname(&u)),
        _ => true, // not a web URL: the navigation guards decide
    }
}

/// Profile names: lowercase letters, digits and dashes (they become storage folder names).
pub fn valid_profile_name(name: &str) -> bool {
    static RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[a-z0-9][a-z0-9-]{0,31}$").unwrap());
    RE.is_match(name)
}

/// `DANGEROUS_URL_SCHEME` of `web-url.ts`: what `WebUrlInput` refuses before main checks it again.
pub fn web_url_input_ok(u: &str) -> Result<(), orbyte_core::AppError> {
    static RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^(javascript|data|file|vbscript|blob|about|chrome|view-source):").unwrap());
    if u.is_empty() || u.chars().count() > 2048 {
        return Err(orbyte_core::AppError::validation("Invalid request at url: must be 1 to 2048 characters"));
    }
    if RE.is_match(u.trim()) {
        return Err(orbyte_core::AppError::validation("Only http and https URLs are allowed"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(input: &str) -> String {
        match resolve_address(input) {
            Ok(u) => u,
            Err(r) => format!("ERR:{r}"),
        }
    }

    #[test]
    fn keeps_full_web_addresses() {
        assert_eq!(url("https://www.youtube.com/watch?v=abc"), "https://www.youtube.com/watch?v=abc");
        assert_eq!(url("http://example.com"), "http://example.com/");
    }
    #[test]
    fn adds_https_to_hosts_and_http_to_loopback() {
        assert_eq!(url("amazon.in"), "https://amazon.in/");
        assert_eq!(url("music.youtube.com/browse"), "https://music.youtube.com/browse");
        assert_eq!(url("localhost:3000"), "http://localhost:3000/");
        assert_eq!(url("127.0.0.1:5173/x"), "http://127.0.0.1:5173/x");
    }
    #[test]
    fn searches_anything_else() {
        assert_eq!(url("lofi hip hop"), "https://www.google.com/search?q=lofi%20hip%20hop");
        assert_eq!(url("weather"), "https://www.google.com/search?q=weather");
        assert!(url("what is 1.5 times 2").contains("google.com/search?q="));
    }
    #[test]
    fn refuses_non_web_schemes_credentials_and_empty() {
        for bad in ["javascript:alert(1)", "file:///C:/Windows/win.ini", "data:text/html,<b>x</b>", "view-source:https://a.com", "chrome://settings", "about:blank", "ftp://a.com", "blob:https://a.com/x"] {
            assert!(url(bad).starts_with("ERR:"), "{bad}");
        }
        assert!(url("https://user:pw@example.com").starts_with("ERR:"));
        assert!(url("   ").starts_with("ERR:"));
    }
    #[test]
    fn navigation_rules() {
        assert!(is_web_url("https://a.com/x"));
        assert!(!is_web_url("file:///x"));
        assert!(!is_web_url("intent://x#Intent;end"));
        assert!(!is_web_url("https://u:p@a.com"));
        assert!(!is_web_url("not a url"));
        assert!(is_allowed_frame_url("about:blank"));
        assert!(is_allowed_frame_url("about:srcdoc"));
        assert!(!is_allowed_frame_url("data:text/html,x"));
        assert!(!is_allowed_frame_url("javascript:1"));
    }
    #[test]
    fn grants_only_clipboard_write() {
        assert!(permission_allowed("clipboard-sanitized-write"));
        for p in ["media", "geolocation", "notifications", "midi", "clipboard-read", "fullscreen", "openExternal", "usb", "hid", "serial"] {
            assert!(!permission_allowed(p));
        }
    }
    #[test]
    fn user_agent_and_tab_label() {
        let ua = browser_user_agent("142.0.7444.59", "win32");
        assert!(ua.contains("Chrome/142.0.0.0"));
        assert!(ua.contains("Windows NT 10.0"));
        assert!(!ua.to_lowercase().contains("electron") && !ua.to_lowercase().contains("orbyte"));
        assert_eq!(tab_label(" Home ", "https://a.com"), "Home");
        assert_eq!(tab_label("", "https://www.a.com/x"), "www.a.com");
    }
    #[test]
    fn browser_keys() {
        let k = |key: &str, control: bool, meta: bool, alt: bool, shift: bool| KeyInput { key_down: true, key: key.into(), control, meta, alt, shift };
        assert_eq!(browser_key(&k("t", true, false, false, false), false), Some(BrowserKeyAction::New));
        assert_eq!(browser_key(&k("W", true, false, false, false), false), Some(BrowserKeyAction::Close));
        assert_eq!(browser_key(&k("Tab", true, false, false, true), false), Some(BrowserKeyAction::Prev));
        assert_eq!(browser_key(&k("ArrowLeft", false, false, true, false), false), Some(BrowserKeyAction::Back));
        assert_eq!(browser_key(&k("l", false, true, false, false), true), Some(BrowserKeyAction::Address));
        assert_eq!(browser_key(&k("c", true, false, false, false), false), None);
        let mut up = k("t", true, false, false, false);
        up.key_down = false;
        assert_eq!(browser_key(&up, false), None);
    }
    #[test]
    fn ad_hosts() {
        assert!(is_ad_host("doubleclick.net"));
        assert!(is_ad_host("stats.g.DOUBLECLICK.net."));
        assert!(is_ad_host("pagead2.googlesyndication.com"));
        assert!(!is_ad_host("notdoubleclick.net"));
        assert!(!is_ad_host("www.google.com"));
        assert!(!is_ad_host("youtube.com"));
        assert!(!browser_request_allowed("https://ad.doubleclick.net/x"));
        assert!(browser_request_allowed("https://youtube.com/x"));
    }
    #[test]
    fn popups_and_favicons() {
        assert_eq!(popup_size("width=500,height=600"), (500, 600));
        assert_eq!(popup_size("width=50,height=5000"), (320, 900));
        assert_eq!(popup_size(""), (500, 640));
        assert_eq!(favicon_data_url("image/png; charset=x", &[1, 2, 3]).unwrap(), "data:image/png;base64,AQID");
        assert!(favicon_data_url("text/html", &[1]).is_none());
        assert!(favicon_data_url("image/png", &vec![0u8; MAX_FAVICON_BYTES + 1]).is_none());
        assert!(favicon_data_url("image/png", &[]).is_none());
    }
    #[test]
    fn encode_like_js() {
        assert_eq!(encode_uri_component("a b&c/é"), "a%20b%26c%2F%C3%A9");
        assert_eq!(encode_uri_component("-_.!~*'()"), "-_.!~*'()");
    }
}
