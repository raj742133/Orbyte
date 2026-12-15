//! Port of `src/main/github/auth.ts`: GitHub sign-in with the OAuth App Device Flow (client ID only, no client
//! secret, no redirect server). The token is stored only through `services.secrets` and never leaves the backend.
use crate::http::{http, HttpRequest};
use orbyte_core::{AppError, AppResult, ErrorCode, Services};
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use regex::Regex;
use serde::Serialize;
use serde_json::Value;
use std::sync::Arc;
use std::time::Duration;
use tokio::time::Instant;

pub const DEVICE_VERIFY_URL: &str = "https://github.com/login/device";
pub const SCOPES: &str = "repo read:user";
/// Secret names (the TS app kept one secrets row with label `GitHub (<login>)`).
pub const TOKEN_SECRET: &str = "github"; // same provider id as the Electron app, so existing sign-ins carry over
pub const LOGIN_SECRET: &str = "github-login";
const UA: &str = "Orbyte-IDE";
static CLIENT_ID: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[A-Za-z0-9._-]{8,64}$").unwrap());

/// `GithubState` (src/shared/schemas/github.ts): the only thing the UI sees.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GithubState {
    pub configured: bool,
    pub phase: &'static str,
    pub login: Option<String>,
    pub user_code: Option<String>,
    pub verification_uri: Option<String>,
    pub error: Option<String>,
}

struct Pending {
    user_code: String,
}

#[derive(Default)]
struct AuthInner {
    pending: Option<Pending>,
    error: Option<String>,
    /// Bumps on cancel / new sign-in so a stale poll loop stops quietly.
    run: u64,
}

struct Auth(Mutex<AuthInner>);

fn auth(s: &Services) -> Arc<Auth> {
    s.singleton("github:auth", || Auth(Mutex::new(AuthInner::default())))
}

/// Read on every use so a client ID saved in Settings takes effect without a restart.
fn client_id(s: &Services) -> Option<String> {
    let v = s.setting("githubClientId");
    match v.as_str() {
        Some(x) if !x.is_empty() => Some(x.to_string()),
        _ => std::env::var("ORBYTE_GITHUB_CLIENT_ID").ok().filter(|x| !x.is_empty()),
    }
}

fn is_configured(s: &Services) -> bool {
    client_id(s).is_some_and(|c| CLIENT_ID.is_match(&c))
}

fn saved_token(s: &Services) -> Option<String> {
    s.secrets.get(TOKEN_SECRET).ok().flatten().filter(|t| !t.is_empty())
}

/// The signed-in login, if any.
pub fn login(s: &Services) -> Option<String> {
    saved_token(s)?;
    s.secrets.get(LOGIN_SECRET).ok().flatten()
}

pub fn state(s: &Services) -> GithubState {
    let configured = is_configured(s);
    if saved_token(s).is_some() {
        return GithubState { configured, phase: "signedIn", login: s.secrets.get(LOGIN_SECRET).ok().flatten(), user_code: None, verification_uri: None, error: None };
    }
    let a = auth(s);
    let g = a.0.lock();
    if let Some(p) = &g.pending {
        return GithubState { configured, phase: "pending", login: None, user_code: Some(p.user_code.clone()), verification_uri: Some(DEVICE_VERIFY_URL.into()), error: None };
    }
    GithubState { configured, phase: "idle", login: None, user_code: None, verification_uri: None, error: g.error.clone() }
}

/// Backend only (git push credential, REST calls). Errors when signed out. Never exposed over IPC.
pub fn token(s: &Services) -> AppResult<String> {
    match saved_token(s) {
        Some(t) => {
            orbyte_core::redact::REDACTOR.register(&t);
            Ok(t)
        }
        None => Err(AppError::new(ErrorCode::PermissionDenied, "Not signed in to GitHub")),
    }
}

fn form(pairs: &[(&str, &str)]) -> String {
    pairs.iter().map(|(k, v)| format!("{}={}", url_encode(k), url_encode(v))).collect::<Vec<_>>().join("&")
}

/// `application/x-www-form-urlencoded` (URLSearchParams: space → '+').
fn url_encode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'*' | b'-' | b'.' | b'_' => out.push(b as char),
            b' ' => out.push('+'),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

async fn post(s: &Services, url: &str, body: &[(&str, &str)]) -> Result<(u16, bool, Value), String> {
    let req = HttpRequest::new("POST", url)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .header("Accept", "application/json")
        .header("User-Agent", UA)
        .body(form(body))
        .timeout(Duration::from_secs(15));
    let r = http(s).send(req).await?;
    Ok((r.status, r.ok(), r.json_or_empty()))
}

fn s_of(v: &Value, k: &str) -> Option<String> {
    v.get(k).and_then(Value::as_str).map(String::from)
}
fn n_of(v: &Value, k: &str) -> Option<f64> {
    v.get(k).and_then(Value::as_f64).filter(|x| x.is_finite())
}

pub async fn sign_in(s: &Arc<Services>) -> AppResult<GithubState> {
    if !is_configured(s) {
        return Err(AppError::validation("GitHub sign-in is not configured: enter your OAuth App client ID in Settings → Accounts (or set ORBYTE_GITHUB_CLIENT_ID)."));
    }
    if saved_token(s).is_some() {
        return Ok(state(s));
    }
    let id = {
        let a = auth(s);
        let mut g = a.0.lock();
        g.run += 1;
        g.error = None;
        g.pending = None;
        g.run
    };
    let cid = client_id(s).unwrap_or_default();
    let (status, ok, data) = post(s, "https://github.com/login/device/code", &[("client_id", &cid), ("scope", SCOPES)]).await.map_err(|_| AppError::new(ErrorCode::Internal, "GitHub did not start sign-in: network error"))?;
    let user_code = s_of(&data, "user_code");
    let device_code = s_of(&data, "device_code");
    let (Some(user_code), Some(device_code), true) = (user_code, device_code, ok) else {
        let why = s_of(&data, "error_description").or_else(|| s_of(&data, "error")).unwrap_or_else(|| format!("HTTP {status}"));
        return Err(AppError::new(ErrorCode::Internal, format!("GitHub did not start sign-in: {why}")));
    };
    let expires_at = Instant::now() + Duration::from_secs_f64(n_of(&data, "expires_in").unwrap_or(900.0).max(0.0));
    {
        let a = auth(s);
        let mut g = a.0.lock();
        if g.run == id {
            g.pending = Some(Pending { user_code });
        }
    }
    // Only the fixed device page is ever opened; the URL GitHub returns is ignored.
    let _ = s.shell().open_external(DEVICE_VERIFY_URL);
    let interval = n_of(&data, "interval").unwrap_or(5.0);
    let s2 = s.clone();
    tokio::spawn(async move { poll(s2, id, device_code, interval, expires_at).await });
    Ok(state(s))
}

fn current(s: &Services, id: u64) -> bool {
    auth(s).0.lock().run == id
}

async fn poll(s: Arc<Services>, id: u64, device_code: String, interval_sec: f64, expires_at: Instant) {
    let res = poll_inner(&s, id, &device_code, interval_sec, expires_at).await;
    let a = auth(&s);
    let mut g = a.0.lock();
    if g.run != id {
        return;
    }
    g.pending = None;
    match res {
        Ok(()) => g.error = None,
        Err(e) => g.error = Some(e),
    }
}

async fn poll_inner(s: &Arc<Services>, id: u64, device_code: &str, interval_sec: f64, expires_at: Instant) -> Result<(), String> {
    let mut interval = interval_sec.max(1.0);
    let expired = "The code expired. Start sign-in again.".to_string();
    while current(s, id) {
        tokio::time::sleep(Duration::from_secs_f64(interval)).await;
        if !current(s, id) {
            return Ok(());
        }
        if Instant::now() >= expires_at {
            return Err(expired);
        }
        let cid = client_id(s).unwrap_or_default();
        let (_, _, data) = post(s, "https://github.com/login/oauth/access_token", &[("client_id", &cid), ("device_code", device_code), ("grant_type", "urn:ietf:params:oauth:grant-type:device_code")])
            .await
            .map_err(|_| "Sign-in failed".to_string())?;
        match s_of(&data, "error").as_deref() {
            Some("authorization_pending") => continue,
            Some("slow_down") => {
                interval = n_of(&data, "interval").unwrap_or(interval + 5.0).max(interval + 1.0);
                continue;
            }
            Some("expired_token") => return Err(expired),
            Some("access_denied") => return Err("Sign-in was denied on GitHub.".into()),
            Some(e) => return Err(format!("GitHub sign-in failed ({e}).")),
            None => {}
        }
        let Some(tok) = s_of(&data, "access_token") else { return Err("GitHub sign-in failed (no token returned).".into()) };
        orbyte_core::redact::REDACTOR.register(&tok);
        let scope = s_of(&data, "scope").unwrap_or_default();
        if !scope.split([' ', ',']).any(|x| x == "repo") {
            return Err("GitHub did not grant the \"repo\" permission, so Orbyte cannot push. Sign in again and approve it.".into());
        }
        let u = http(s)
            .send(HttpRequest::new("GET", "https://api.github.com/user").header("Authorization", format!("Bearer {tok}")).header("Accept", "application/vnd.github+json").header("User-Agent", UA).timeout(Duration::from_secs(15)))
            .await;
        let login = match u {
            Ok(r) if r.ok() => s_of(&r.json_or_empty(), "login"),
            _ => None,
        };
        let Some(login) = login else { return Err("Could not read your GitHub profile with the new token.".into()) };
        if !current(s, id) {
            return Ok(());
        }
        let stored = s.secrets.set(TOKEN_SECRET, &tok).and_then(|_| s.secrets.set(LOGIN_SECRET, &login));
        if let Err(e) = stored {
            let _ = s.secrets.delete(TOKEN_SECRET);
            return Err(if e.code == ErrorCode::PermissionDenied { "Saving the token was not approved.".into() } else { e.message });
        }
        return Ok(());
    }
    Ok(())
}

pub fn cancel(s: &Services) -> GithubState {
    {
        let a = auth(s);
        let mut g = a.0.lock();
        g.run += 1;
        g.pending = None;
        g.error = None;
    }
    state(s)
}

pub fn sign_out(s: &Services) -> AppResult<GithubState> {
    {
        let a = auth(s);
        let mut g = a.0.lock();
        g.run += 1;
        g.pending = None;
        g.error = None;
    }
    s.secrets.delete(TOKEN_SECRET)?;
    s.secrets.delete(LOGIN_SECRET)?;
    Ok(state(s))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn form_encoding_matches_url_search_params() {
        assert_eq!(form(&[("scope", "repo read:user"), ("x", "a&b=c")]), "scope=repo+read%3Auser&x=a%26b%3Dc");
    }
}
