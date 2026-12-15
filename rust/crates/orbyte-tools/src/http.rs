//! REST client (Thunder Client extension): one user-built request, http/https only, 30 s, body capped at 5 MB.
use futures::StreamExt;
use orbyte_core::{AppError, AppResult};
use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};

pub const MAX_BODY: usize = 5 * 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
pub enum Method {
    GET,
    POST,
    PUT,
    PATCH,
    DELETE,
    HEAD,
    OPTIONS,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Header {
    pub name: String,
    pub value: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct HttpRequest {
    pub method: Method,
    pub url: String,
    pub headers: Vec<Header>,
    #[serde(default)]
    pub body: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HttpResponse {
    pub status: u16,
    pub status_text: String,
    pub ms: u64,
    pub headers: Vec<Header>,
    pub body: String,
    pub size: usize,
    pub truncated: bool,
}

impl HttpRequest {
    /// The Zod schema's limits: url is a URL of at most 8000 chars, ≤100 headers (name ≤200, value ≤8000), body ≤5 MB.
    fn validate(&self) -> AppResult<reqwest::Url> {
        if self.url.chars().count() > 8000 || self.headers.len() > 100 || self.headers.iter().any(|h| h.name.chars().count() > 200 || h.value.chars().count() > 8000) {
            return Err(AppError::validation("Invalid request: too large"));
        }
        if self.body.as_ref().is_some_and(|b| b.chars().count() > 5_000_000) {
            return Err(AppError::validation("Invalid request at body: too large"));
        }
        reqwest::Url::parse(&self.url).map_err(|_| AppError::validation("Invalid request at url: Invalid URL"))
    }
}

pub async fn send_http(req: HttpRequest) -> AppResult<HttpResponse> {
    let url = req.validate()?;
    if url.scheme() != "http" && url.scheme() != "https" {
        // A plain Error in TS, so the user sees "Internal error".
        return Err(AppError::internal("Only http and https URLs are supported."));
    }
    let method = match req.method {
        Method::GET => reqwest::Method::GET,
        Method::POST => reqwest::Method::POST,
        Method::PUT => reqwest::Method::PUT,
        Method::PATCH => reqwest::Method::PATCH,
        Method::DELETE => reqwest::Method::DELETE,
        Method::HEAD => reqwest::Method::HEAD,
        Method::OPTIONS => reqwest::Method::OPTIONS,
    };
    let mut headers = reqwest::header::HeaderMap::new();
    for h in &req.headers {
        let name = h.name.trim();
        if name.is_empty() {
            continue;
        }
        let n = reqwest::header::HeaderName::from_bytes(name.as_bytes()).map_err(AppError::internal)?;
        let v = reqwest::header::HeaderValue::from_str(&h.value).map_err(AppError::internal)?;
        headers.append(n, v);
    }
    // Like Node's fetch: redirects followed, no proxy from the environment.
    let client = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::limited(20)).timeout(TIMEOUT).build().map_err(AppError::internal)?;
    let mut rb = client.request(method, url).headers(headers);
    if let Some(body) = req.body {
        if req.method != Method::GET && req.method != Method::HEAD {
            rb = rb.body(body);
        }
    }
    let started = Instant::now();
    let res = rb.send().await.map_err(AppError::internal)?;
    let status = res.status();
    let resp_headers = fetch_headers(res.headers());
    let mut stream = res.bytes_stream();
    let mut buf: Vec<u8> = Vec::new();
    let mut size = 0usize;
    let mut truncated = false;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(AppError::internal)?;
        size += chunk.len();
        if size > MAX_BODY {
            truncated = true;
            break;
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(HttpResponse {
        status: status.as_u16(),
        status_text: status.canonical_reason().unwrap_or("").to_string(),
        ms: started.elapsed().as_millis() as u64,
        headers: resp_headers,
        body: String::from_utf8_lossy(&buf).into_owned(),
        size,
        truncated,
    })
}

/// `[...response.headers]` in fetch: lower-case names, sorted, repeated headers joined with ", " (except
/// set-cookie, listed once per value), at most 200.
pub fn fetch_headers(h: &reqwest::header::HeaderMap) -> Vec<Header> {
    let mut names: Vec<String> = h.keys().map(|k| k.as_str().to_ascii_lowercase()).collect();
    names.sort();
    names.dedup();
    let mut out = Vec::new();
    for n in names {
        let vals: Vec<String> = h.get_all(n.as_str()).iter().map(|v| String::from_utf8_lossy(v.as_bytes()).into_owned()).collect();
        if n == "set-cookie" {
            out.extend(vals.into_iter().map(|value| Header { name: n.clone(), value }));
        } else {
            out.push(Header { name: n, value: vals.join(", ") });
        }
    }
    out.truncate(200);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    /// A one-shot HTTP server on 127.0.0.1 that records the raw request and answers with `reply`.
    async fn serve_once(reply: Vec<u8>) -> (String, tokio::task::JoinHandle<String>) {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/x", l.local_addr().unwrap());
        let h = tokio::spawn(async move {
            let (mut s, _) = l.accept().await.unwrap();
            let mut req = Vec::new();
            let mut buf = [0u8; 4096];
            loop {
                let n = s.read(&mut buf).await.unwrap();
                req.extend_from_slice(&buf[..n]);
                let text = String::from_utf8_lossy(&req).to_string();
                if let Some(end) = text.find("\r\n\r\n") {
                    let len = text.lines().find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap())).unwrap_or(0);
                    if req.len() >= end + 4 + len {
                        break;
                    }
                }
                if n == 0 {
                    break;
                }
            }
            let _ = s.write_all(&reply).await;
            let _ = s.shutdown().await;
            String::from_utf8_lossy(&req).into_owned()
        });
        (url, h)
    }

    #[tokio::test]
    async fn sends_method_headers_and_body_and_reports_the_response() {
        let (url, h) = serve_once(b"HTTP/1.1 201 Created\r\ncontent-type: application/json\r\nx-b: 1\r\nX-B: 2\r\ncontent-length: 11\r\nconnection: close\r\n\r\n{\"ok\":true}".to_vec()).await;
        let r = send_http(HttpRequest { method: Method::POST, url, headers: vec![Header { name: "X-A".into(), value: "1".into() }, Header { name: " ".into(), value: "ignored".into() }], body: Some("{}".into()) }).await.unwrap();
        assert_eq!((r.status, r.status_text.as_str(), r.body.as_str(), r.size, r.truncated), (201, "Created", "{\"ok\":true}", 11, false));
        assert!(r.headers.contains(&Header { name: "x-b".into(), value: "1, 2".into() }));
        let raw = h.await.unwrap();
        assert!(raw.starts_with("POST /x"));
        assert!(raw.to_ascii_lowercase().contains("x-a: 1"));
        assert!(raw.ends_with("{}"));
        assert!(!raw.contains("ignored"));
    }

    #[tokio::test]
    async fn refuses_non_http_urls_and_drops_a_get_body() {
        let e = send_http(HttpRequest { method: Method::GET, url: "file:///etc/passwd".into(), headers: vec![], body: None }).await.unwrap_err();
        assert_eq!(e.code, orbyte_core::ErrorCode::Internal);
        let (url, h) = serve_once(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n".to_vec()).await;
        send_http(HttpRequest { method: Method::GET, url, headers: vec![], body: Some("x".into()) }).await.unwrap();
        let raw = h.await.unwrap();
        assert!(raw.ends_with("\r\n\r\n"), "GET must not carry a body: {raw:?}");
    }

    #[tokio::test]
    async fn caps_the_body_at_5_mb() {
        let mut reply = format!("HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n", MAX_BODY + 70_000).into_bytes();
        reply.extend(vec![b'a'; MAX_BODY + 70_000]);
        let (url, _h) = serve_once(reply).await;
        let r = send_http(HttpRequest { method: Method::GET, url, headers: vec![], body: None }).await.unwrap();
        assert!(r.truncated);
        assert!(r.body.len() <= MAX_BODY && r.size > MAX_BODY);
    }

    #[tokio::test]
    async fn handler_validates_like_zod() {
        let mut r = orbyte_core::Router::new();
        crate::register(&mut r);
        let s = orbyte_core::Services::for_tests();
        let v = r.dispatch(&s, "tools:http", true, serde_json::json!({ "method": "TRACE", "url": "http://a/", "headers": [] })).await;
        assert_eq!(v["code"], "VALIDATION");
        let v = r.dispatch(&s, "tools:http", true, serde_json::json!({ "method": "GET", "url": "not a url", "headers": [] })).await;
        assert_eq!(v["code"], "VALIDATION");
        let v = r.dispatch(&s, "tools:http", true, serde_json::json!({ "method": "GET", "url": "http://a/", "headers": [{ "name": "a", "value": "b", "x": 1 }] })).await;
        assert_eq!(v["code"], "VALIDATION");
    }
}
