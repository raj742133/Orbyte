//! The small HTTP surface the update check and the Claude usage card need (one GET, no redirects), behind a trait so
//! tests never touch the network.
use std::time::Duration;

#[derive(Debug, Clone)]
pub struct HttpResponse {
    pub status: u16,
    pub body: Vec<u8>,
}

impl HttpResponse {
    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }
    pub fn json(&self) -> Option<serde_json::Value> {
        serde_json::from_slice(&self.body).ok()
    }
}

#[async_trait::async_trait]
pub trait Http: Send + Sync {
    /// A GET that refuses redirects (`redirect: 'error'` in TS): a 3xx is an error, like a network failure.
    async fn get(&self, url: &str, headers: &[(&str, &str)], timeout: Duration) -> Result<HttpResponse, String>;
}

/// Largest reply body read (the API answers are a few KB).
const MAX_BODY: usize = 4 * 1024 * 1024;

pub struct ReqwestHttp {
    client: reqwest::Client,
}

impl Default for ReqwestHttp {
    fn default() -> Self {
        let client = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).build().unwrap_or_default();
        Self { client }
    }
}

#[async_trait::async_trait]
impl Http for ReqwestHttp {
    async fn get(&self, url: &str, headers: &[(&str, &str)], timeout: Duration) -> Result<HttpResponse, String> {
        let mut req = self.client.get(url).timeout(timeout);
        for (k, v) in headers {
            req = req.header(*k, *v);
        }
        let mut res = req.send().await.map_err(|e| e.without_url().to_string())?;
        let status = res.status().as_u16();
        if (300..400).contains(&status) {
            return Err("redirect refused".into());
        }
        let mut body = Vec::new();
        while let Some(chunk) = res.chunk().await.map_err(|e| e.without_url().to_string())? {
            body.extend_from_slice(&chunk);
            if body.len() > MAX_BODY {
                return Err("reply too large".into());
            }
        }
        Ok(HttpResponse { status, body })
    }
}
