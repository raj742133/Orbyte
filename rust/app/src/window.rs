//! Main-window options and origin guards (port of `src/main/window.ts`). Pure functions, unit-tested.

/// The origin the built renderer is served from (Tauri's asset protocol: `http://tauri.localhost` on Windows).
#[cfg(windows)]
pub const APP_ORIGIN: &str = "http://tauri.localhost";
#[cfg(not(windows))]
pub const APP_ORIGIN: &str = "tauri://localhost";

/// `scheme://host[:port]` of a URL, None when it has no host.
pub fn origin_of(url: &str) -> Option<String> {
    let u = url::Url::parse(url).ok()?;
    match u.origin() {
        url::Origin::Tuple(..) => Some(u.origin().ascii_serialization()),
        url::Origin::Opaque(_) => None,
    }
}

/// A dev server is trusted only on a loopback host.
pub fn loopback_origin(url: Option<&str>) -> Option<String> {
    let o = origin_of(url?)?;
    let u = url::Url::parse(&o).ok()?;
    let host = u.host_str()?;
    (matches!(u.scheme(), "http" | "https") && ["localhost", "127.0.0.1", "[::1]"].contains(&host)).then_some(o)
}

/// Origins whose pages may call the backend. Production builds allow only the app's own origin.
pub fn allowed_origins(is_dev: bool, dev_url: Option<&str>) -> Vec<String> {
    let mut v = vec![APP_ORIGIN.to_string()];
    if is_dev {
        if let Some(d) = loopback_origin(dev_url) {
            v.push(d);
        }
    }
    v
}

/// Dev-only CSP for a Vite server on loopback (for a future `ORBYTE_DEV_URL` dev mode; Tauri applies the production CSP).
#[allow(dead_code)]
pub fn dev_csp(dev_origin: &str) -> String {
    let ws = dev_origin.replacen("http", "ws", 1);
    format!("default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src blob:; connect-src 'self' {dev_origin} {ws}; object-src 'none'; base-uri 'none'")
}

/// First-paint background and caption-glyph colour per theme.
pub fn window_colors(dark: bool) -> (&'static str, &'static str) {
    if dark {
        ("#0a0e15", "#b6bfce")
    } else {
        ("#f1f4f8", "#4f545c")
    }
}

pub fn rgb(hex: &str) -> (u8, u8, u8) {
    let p = |i: usize| u8::from_str_radix(&hex[i..i + 2], 16).unwrap_or(0);
    (p(1), p(3), p(5))
}

pub const WIDTH: f64 = 1280.0;
pub const HEIGHT: f64 = 800.0;
pub const MIN_WIDTH: f64 = 720.0;
pub const MIN_HEIGHT: f64 = 480.0;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn production_allows_only_the_app_origin() {
        assert_eq!(allowed_origins(false, Some("http://localhost:5173")), vec![APP_ORIGIN]);
        assert_eq!(allowed_origins(false, None), vec![APP_ORIGIN]);
    }

    #[test]
    fn dev_adds_only_a_loopback_dev_server() {
        assert_eq!(allowed_origins(true, Some("http://localhost:5173/")), vec![APP_ORIGIN.to_string(), "http://localhost:5173".into()]);
        assert_eq!(allowed_origins(true, Some("http://127.0.0.1:5173/x")), vec![APP_ORIGIN.to_string(), "http://127.0.0.1:5173".into()]);
        assert_eq!(allowed_origins(true, Some("http://[::1]:5173")), vec![APP_ORIGIN.to_string(), "http://[::1]:5173".into()]);
        assert_eq!(allowed_origins(true, Some("https://evil.example:5173")), vec![APP_ORIGIN]);
        assert_eq!(allowed_origins(true, Some("file:///C:/x")), vec![APP_ORIGIN]);
        assert_eq!(allowed_origins(true, Some("not a url")), vec![APP_ORIGIN]);
        assert_eq!(allowed_origins(true, None), vec![APP_ORIGIN]);
    }

    #[test]
    fn dev_csp_names_the_dev_server_and_its_socket() {
        let c = dev_csp("http://localhost:5173");
        assert!(c.contains("connect-src 'self' http://localhost:5173 ws://localhost:5173;"));
        assert!(c.contains("object-src 'none'") && c.contains("base-uri 'none'"));
    }

    #[test]
    fn colours_per_theme() {
        assert_eq!(window_colors(true), ("#0a0e15", "#b6bfce"));
        assert_eq!(window_colors(false), ("#f1f4f8", "#4f545c"));
        assert_eq!(rgb("#0a0e15"), (10, 14, 21));
    }

    #[test]
    fn origin_of_ignores_paths_and_opaque_urls() {
        assert_eq!(origin_of("http://tauri.localhost/index.html").as_deref(), Some("http://tauri.localhost"));
        assert_eq!(origin_of("data:text/html,x"), None);
    }
}
