//! Optional headless system Chrome for reading pages outside the loopback preview (port of `external-browser.ts`).
//!  - Own process, own throw-away profile, no extensions, no sync, no Orbyte cookies or credentials.
//!  - Only http(s) URLs. Anything not loopback needs a native yes for that exact origin, once per session.
//!  - Output is untrusted page text, capped.
use crate::browser_policy::{hostname, is_loopback_host, origin};
use crate::cdp::{Cdp, Chrome};
use orbyte_core::{AppError, AppResult, ErrorCode, Services};
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;
use url::Url;

const MAX_TEXT: usize = 40_000;

pub fn check_url(raw: &str) -> AppResult<Url> {
    let u = Url::parse(raw).map_err(|_| AppError::validation("Not a valid URL"))?;
    if u.scheme() != "http" && u.scheme() != "https" {
        return Err(AppError::validation("Only http and https URLs can be opened"));
    }
    if !u.username().is_empty() || u.password().is_some() {
        return Err(AppError::validation("URLs with credentials are refused"));
    }
    Ok(u)
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct ExternalPage {
    pub url: String,
    pub title: String,
    pub text: String,
    pub truncated: bool,
}

pub type ConfirmFn = Arc<dyn Fn(String) -> Pin<Box<dyn Future<Output = bool> + Send>> + Send + Sync>;

/// The native approval for a site in headless Chrome (same wording as index.ts `confirmSite`).
pub fn site_confirm(services: &Arc<Services>) -> ConfirmFn {
    let s = Arc::downgrade(services);
    Arc::new(move |o: String| {
        let s = s.clone();
        Box::pin(async move {
            let Some(s) = s.upgrade() else { return false };
            let detail = format!("{o}\n\nOrbyte will load it in a separate, signed-out Chrome profile and read the page text. The page is untrusted. This approval lasts until Orbyte quits.");
            crate::views::confirm(&s, "Open this site in headless Chrome?", &detail, "Allow this site").await
        })
    })
}

pub struct ExternalBrowser {
    allowed: Mutex<HashSet<String>>,
    confirm: ConfirmFn,
    chrome_path: Option<PathBuf>,
}

impl ExternalBrowser {
    pub fn new(confirm: ConfirmFn, chrome_path: Option<PathBuf>) -> Self {
        Self { allowed: Mutex::new(HashSet::new()), confirm, chrome_path }
    }

    pub fn get(services: &Arc<Services>) -> Arc<ExternalBrowser> {
        let c = site_confirm(services);
        services.singleton("web:external-browser", move || Holder(Arc::new(ExternalBrowser::new(c, None)))).0.clone()
    }

    async fn approve(&self, u: &Url) -> AppResult<()> {
        let o = origin(u);
        if is_loopback_host(&hostname(u)) || self.allowed.lock().contains(&o) {
            return Ok(());
        }
        if !(self.confirm)(o.clone()).await {
            return Err(AppError::new(ErrorCode::PermissionDenied, format!("Opening {o} was not approved")));
        }
        self.allowed.lock().insert(o);
        Ok(())
    }

    /// Opens the URL in a fresh headless Chrome, reads title and text, and closes it again.
    pub async fn read(&self, raw: &str) -> AppResult<ExternalPage> {
        let u = check_url(raw)?;
        self.approve(&u).await?;
        let mut chrome = Chrome::launch(self.chrome_path.as_deref(), "orbyte-ext-").await?;
        let r = self.read_in(&chrome, &u).await;
        chrome.shutdown().await;
        r
    }

    async fn read_in(&self, chrome: &Chrome, u: &Url) -> AppResult<ExternalPage> {
        let (load_tx, mut load_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        let cdp = Cdp::connect(
            &chrome.ws_url,
            Arc::new(move |m, _p, sid| {
                if m == "Page.loadEventFired" {
                    let _ = load_tx.send(sid.unwrap_or_default());
                }
            }),
        )
        .await?;
        let target = cdp.send("Target.createTarget", json!({ "url": "about:blank" }), None).await?;
        let att = cdp.send("Target.attachToTarget", json!({ "targetId": target["targetId"], "flatten": true }), None).await?;
        let sid = att["sessionId"].as_str().unwrap_or("").to_string();
        cdp.send("Page.enable", json!({}), Some(&sid)).await?;
        cdp.send("Page.navigate", json!({ "url": u.as_str() }), Some(&sid)).await?;
        let _ = tokio::time::timeout(Duration::from_secs(20), async {
            while let Some(s) = load_rx.recv().await {
                if s == sid {
                    break;
                }
            }
        })
        .await;
        let ev = cdp.send("Runtime.evaluate", json!({ "expression": "JSON.stringify({url:location.href,title:document.title,text:document.body?document.body.innerText:\"\"})", "returnByValue": true }), Some(&sid)).await?;
        cdp.close();
        let page: Value = serde_json::from_str(ev["result"]["value"].as_str().unwrap_or("{}")).map_err(|_| AppError::new(ErrorCode::ProviderFailed, "The page could not be read"))?;
        let final_url = page["url"].as_str().unwrap_or("").to_string();
        // A redirect to another origin needs the same approval; the text of an unapproved origin is dropped.
        let f = check_url(&final_url)?;
        let fo = origin(&f);
        if !is_loopback_host(&hostname(&f)) && !self.allowed.lock().contains(&fo) {
            if !(self.confirm)(fo.clone()).await {
                return Err(AppError::new(ErrorCode::PermissionDenied, format!("The page redirected to {fo}, which was not approved")));
            }
            self.allowed.lock().insert(fo);
        }
        static SK: once_cell::sync::Lazy<regex::Regex> = once_cell::sync::Lazy::new(|| regex::Regex::new(r"sk-ant-[A-Za-z0-9_-]+").unwrap());
        let text = SK.replace_all(page["text"].as_str().unwrap_or(""), "[redacted]").into_owned();
        let n = text.chars().count();
        Ok(ExternalPage { url: final_url, title: page["title"].as_str().unwrap_or("").chars().take(300).collect(), text: text.chars().take(MAX_TEXT).collect(), truncated: n > MAX_TEXT })
    }
}

struct Holder(Arc<ExternalBrowser>);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_plain_web_urls() {
        assert!(check_url("file:///c:/x").is_err());
        assert!(check_url("javascript:alert(1)").is_err());
        assert!(check_url("https://u:p@example.com/").is_err());
        assert_eq!(hostname(&check_url("http://127.0.0.1:3000/a").unwrap()), "127.0.0.1");
    }

    #[tokio::test]
    async fn refuses_unapproved_origin_without_launching() {
        let asked: Arc<Mutex<Vec<String>>> = Arc::default();
        let a2 = asked.clone();
        let b = ExternalBrowser::new(
            Arc::new(move |o| {
                a2.lock().push(o);
                Box::pin(async { false })
            }),
            Some(PathBuf::from("C:\\nope.exe")),
        );
        let e = b.read("https://example.com/x").await.unwrap_err();
        assert!(e.message.contains("not approved"));
        assert_eq!(*asked.lock(), vec!["https://example.com".to_string()]);
    }

    #[tokio::test]
    async fn reads_a_loopback_page_with_real_chrome() {
        let Some(chrome) = crate::sys::find_chrome() else { return }; // no Chrome/Edge here: nothing to drive
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            while let Ok((mut s, _)) = listener.accept().await {
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let _ = s.read(&mut buf).await;
                    let body = "<title>T1</title><body>hello <b>world</b><script>document.body.append(\" js\")</script>";
                    let _ = s.write_all(format!("HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len()).as_bytes()).await;
                });
            }
        });
        let b = ExternalBrowser::new(Arc::new(|_| Box::pin(async { panic!("should not ask") })), Some(chrome));
        let p = b.read(&format!("http://127.0.0.1:{port}/")).await.unwrap();
        assert_eq!(p.title, "T1");
        assert!(p.text.contains("hello world js"), "{}", p.text);
    }
}
