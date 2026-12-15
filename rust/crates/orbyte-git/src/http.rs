//! The HTTP seam for GitHub and Notion (the TS code injects `fetch`). Production uses reqwest with rustls; tests
//! install a fake with [`set_http`] so nothing touches the network.
use orbyte_core::Services;
use parking_lot::RwLock;
use serde_json::Value;
use std::sync::Arc;
use std::time::Duration;

#[derive(Debug, Clone)]
pub struct HttpRequest {
    pub method: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<String>,
    pub timeout: Duration,
    /// `false` = a redirect is an error (Notion: `redirect: 'error'`), so the token can never follow it elsewhere.
    pub follow_redirects: bool,
    /// Body bytes kept; more sets `too_large` and stops reading.
    pub max_bytes: usize,
}

impl HttpRequest {
    pub fn new(method: &str, url: impl Into<String>) -> Self {
        Self { method: method.into(), url: url.into(), headers: vec![], body: None, timeout: Duration::from_secs(20), follow_redirects: true, max_bytes: 16 * 1024 * 1024 }
    }
    pub fn header(mut self, k: &str, v: impl Into<String>) -> Self {
        self.headers.push((k.to_string(), v.into()));
        self
    }
    pub fn body(mut self, b: impl Into<String>) -> Self {
        self.body = Some(b.into());
        self
    }
    pub fn timeout(mut self, d: Duration) -> Self {
        self.timeout = d;
        self
    }
    pub fn get_header(&self, k: &str) -> Option<&str> {
        self.headers.iter().find(|(n, _)| n.eq_ignore_ascii_case(k)).map(|(_, v)| v.as_str())
    }
}

#[derive(Debug, Clone, Default)]
pub struct HttpResponse {
    pub status: u16,
    /// Header names lower-cased.
    pub headers: Vec<(String, String)>,
    pub body: String,
    /// Declared or actual body size went over `max_bytes`.
    pub too_large: bool,
}

impl HttpResponse {
    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }
    pub fn header(&self, name: &str) -> Option<&str> {
        let n = name.to_ascii_lowercase();
        self.headers.iter().find(|(k, _)| *k == n).map(|(_, v)| v.as_str())
    }
    /// The body as JSON, or `{}` (TS: `res.json().catch(() => ({}))`).
    pub fn json_or_empty(&self) -> Value {
        serde_json::from_str(&self.body).unwrap_or_else(|_| Value::Object(Default::default()))
    }
}

#[async_trait::async_trait]
pub trait Http: Send + Sync {
    /// `Err` = transport failure (DNS, TLS, timeout, refused redirect); its text is never shown to the user.
    async fn send(&self, req: HttpRequest) -> Result<HttpResponse, String>;
}

pub struct ReqwestHttp {
    follow: reqwest::Client,
    no_follow: reqwest::Client,
}

impl ReqwestHttp {
    pub fn new() -> Self {
        let build = |p: reqwest::redirect::Policy| reqwest::Client::builder().redirect(p).build().expect("http client");
        Self { follow: build(reqwest::redirect::Policy::limited(10)), no_follow: build(reqwest::redirect::Policy::none()) }
    }
}

impl Default for ReqwestHttp {
    fn default() -> Self {
        Self::new()
    }
}

#[async_trait::async_trait]
impl Http for ReqwestHttp {
    async fn send(&self, req: HttpRequest) -> Result<HttpResponse, String> {
        let client = if req.follow_redirects { &self.follow } else { &self.no_follow };
        let method = reqwest::Method::from_bytes(req.method.as_bytes()).map_err(|e| e.to_string())?;
        let mut b = client.request(method, &req.url).timeout(req.timeout);
        for (k, v) in &req.headers {
            b = b.header(k, v);
        }
        if let Some(body) = req.body {
            b = b.body(body);
        }
        let mut res = b.send().await.map_err(|e| e.to_string())?;
        let status = res.status();
        if !req.follow_redirects && status.is_redirection() {
            return Err("redirect refused".into());
        }
        let headers: Vec<(String, String)> = res.headers().iter().map(|(k, v)| (k.as_str().to_ascii_lowercase(), v.to_str().unwrap_or("").to_string())).collect();
        let mut out = HttpResponse { status: status.as_u16(), headers, body: String::new(), too_large: false };
        if res.content_length().is_some_and(|n| n as usize > req.max_bytes) {
            out.too_large = true;
            return Ok(out);
        }
        let mut buf: Vec<u8> = Vec::new();
        while let Some(chunk) = res.chunk().await.map_err(|e| e.to_string())? {
            if buf.len() + chunk.len() > req.max_bytes {
                out.too_large = true;
                break;
            }
            buf.extend_from_slice(&chunk);
        }
        out.body = String::from_utf8_lossy(&buf).into_owned();
        Ok(out)
    }
}

struct Slot(RwLock<Option<Arc<dyn Http>>>);

/// The HTTP client for this app instance (reqwest unless a test installed a fake).
pub fn http(s: &Services) -> Arc<dyn Http> {
    let slot = s.singleton("git:http", || Slot(RwLock::new(None)));
    if let Some(h) = slot.0.read().clone() {
        return h;
    }
    let mut w = slot.0.write();
    w.get_or_insert_with(|| Arc::new(ReqwestHttp::new()) as Arc<dyn Http>).clone()
}

/// Replaces the HTTP client (tests).
pub fn set_http(s: &Services, h: Arc<dyn Http>) {
    let slot = s.singleton("git:http", || Slot(RwLock::new(None)));
    *slot.0.write() = Some(h);
}
