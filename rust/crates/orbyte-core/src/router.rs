//! IPC router (ARCHITECTURE §3), the Rust twin of `src/main/ipc/router.ts`:
//! channel → origin → size → validate → safe mode → call → envelope. Never panics on bad input.
//!
//! Requests are serde types; give them `#[serde(deny_unknown_fields)]` to match Zod's `.strict()`, and
//! `#[serde(rename_all = "camelCase")]`. `projectId` is taken off the payload before validation and put in
//! `Ctx::project_id`, so request types never declare it (same as `scoped()` + `scopedHandlers` in TS).
use crate::error::{AppError, ErrorCode};
use crate::redact;
use crate::services::Services;
use crate::{DEFAULT_PROJECT_ID, MAX_PAYLOAD_BYTES};
use futures::future::BoxFuture;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::future::Future;
use std::sync::Arc;

/// `read` handlers run in safe mode; `write` handlers are refused there (same as the TS contract's `permission`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Perm {
    Read,
    Write,
}

/// What a handler gets besides its request: the project it runs for and the shared services.
#[derive(Clone)]
pub struct Ctx {
    pub project_id: String,
    pub services: Arc<Services>,
}

impl Ctx {
    /// The open folder of this project, or `NO_WORKSPACE`.
    pub fn root(&self) -> Result<std::path::PathBuf, AppError> {
        self.services.root(&self.project_id).ok_or_else(AppError::no_workspace)
    }
    pub fn emit(&self, event: &str, payload: Value) {
        self.services.emit(event, payload);
    }
}

/// Request type for channels that take no arguments: accepts `undefined`/`null` and `{}` (after `projectId`
/// is removed), and nothing else.
#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Empty {}

type Handler = Arc<dyn Fn(Ctx, Value) -> BoxFuture<'static, Result<Value, AppError>> + Send + Sync>;

struct Entry {
    perm: Perm,
    handler: Handler,
}

#[derive(Default)]
pub struct Router {
    entries: HashMap<String, Entry>,
}

impl Router {
    pub fn new() -> Self {
        Self::default()
    }

    /// Registers a typed handler. Panics on a duplicate channel (a wiring bug, caught by the contract test).
    pub fn add<Req, Res, F, Fut>(&mut self, channel: &str, perm: Perm, f: F) -> &mut Self
    where
        Req: DeserializeOwned + Send + 'static,
        Res: Serialize + Send + 'static,
        F: Fn(Ctx, Req) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<Res, AppError>> + Send + 'static,
    {
        let f = Arc::new(f);
        let handler: Handler = Arc::new(move |ctx: Ctx, payload: Value| {
            let f = f.clone();
            Box::pin(async move {
                let req: Req = parse_request(payload)?;
                let res = f(ctx, req).await?;
                serde_json::to_value(res).map_err(AppError::internal)
            })
        });
        let prev = self.entries.insert(channel.to_string(), Entry { perm, handler });
        assert!(prev.is_none(), "duplicate IPC handler for {channel}");
        self
    }

    pub fn channels(&self) -> impl Iterator<Item = &str> {
        self.entries.keys().map(String::as_str)
    }

    pub fn has(&self, channel: &str) -> bool {
        self.entries.contains_key(channel)
    }

    /// Runs one IPC call and returns the envelope the renderer expects. `origin_ok` is the caller's origin check
    /// (the app crate compares the webview URL against its allowlist).
    pub async fn dispatch(&self, services: &Arc<Services>, channel: &str, origin_ok: bool, payload: Value) -> Value {
        let fail = |code: ErrorCode, message: &str| json!({ "ok": false, "code": code, "message": redact::redact(message) });
        let Some(entry) = self.entries.get(channel) else {
            return fail(ErrorCode::UnknownChannel, "Unknown channel");
        };
        if !origin_ok {
            return fail(ErrorCode::ForbiddenOrigin, "Sender origin is not allowed");
        }
        let size = serde_json::to_vec(&payload).map(|v| v.len()).unwrap_or(usize::MAX);
        if size > MAX_PAYLOAD_BYTES {
            return fail(ErrorCode::PayloadTooLarge, "Payload exceeds size limit");
        }
        let (project_id, payload) = match take_project_id(payload) {
            Ok(v) => v,
            Err(e) => return fail(e.code, &e.message),
        };
        if entry.perm == Perm::Write && services.safe_mode() {
            return fail(ErrorCode::SafeMode, "Orbyte is in read-only safe mode");
        }
        let ctx = Ctx { project_id, services: services.clone() };
        // A panicking handler must not take the app down: run it as its own task and report INTERNAL.
        let fut = (entry.handler)(ctx, payload);
        match tokio::spawn(fut).await {
            Ok(Ok(data)) => json!({ "ok": true, "data": data }),
            Ok(Err(e)) => fail(e.code, &e.message),
            Err(join) => {
                eprintln!("[orbyte] handler for {channel} panicked: {join}");
                fail(ErrorCode::Internal, "Internal error")
            }
        }
    }
}

/// Removes `projectId` from an object payload. A present but malformed id is a validation error.
fn take_project_id(payload: Value) -> Result<(String, Value), AppError> {
    match payload {
        Value::Object(mut m) => {
            let id = match m.remove("projectId") {
                None | Some(Value::Null) => DEFAULT_PROJECT_ID.to_string(),
                Some(Value::String(s)) if valid_project_id(&s) => s,
                Some(_) => return Err(AppError::validation("Invalid request at projectId: invalid project id")),
            };
            Ok((id, Value::Object(m)))
        }
        other => Ok((DEFAULT_PROJECT_ID.to_string(), other)),
    }
}

/// Same rule as `ProjectId` in the TS contract: 1–64 of `[A-Za-z0-9_-]`.
pub fn valid_project_id(s: &str) -> bool {
    !s.is_empty() && s.len() <= 64 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// `undefined`/`null` is tried as-is first (for `Option<T>` requests), then as `{}` (for structs whose fields
/// are all optional, and `Empty`).
fn parse_request<Req: DeserializeOwned>(payload: Value) -> Result<Req, AppError> {
    let first = serde_json::from_value::<Req>(payload.clone());
    match (first, &payload) {
        (Ok(v), _) => Ok(v),
        (Err(_), Value::Null) => serde_json::from_value::<Req>(Value::Object(Default::default())).map_err(invalid),
        (Err(e), _) => Err(invalid(e)),
    }
}

fn invalid(e: serde_json::Error) -> AppError {
    AppError::validation(format!("Invalid request: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::Services;

    #[derive(Deserialize)]
    #[serde(deny_unknown_fields, rename_all = "camelCase")]
    struct Echo {
        text: String,
        #[serde(default)]
        times: Option<u32>,
    }

    fn router() -> Router {
        let mut r = Router::new();
        r.add("test:echo", Perm::Read, |ctx: Ctx, req: Echo| async move {
            Ok(json!({ "text": req.text.repeat(req.times.unwrap_or(1) as usize), "project": ctx.project_id }))
        });
        r.add("test:write", Perm::Write, |_ctx: Ctx, _req: Empty| async move { Ok(true) });
        r.add("test:fail", Perm::Read, |_ctx: Ctx, _req: Empty| async move {
            Err::<(), _>(AppError::new(ErrorCode::Conflict, "token ghp_abcdefghijklmnopqrstuvwxyz0123456789 clash"))
        });
        r.add("test:panic", Perm::Read, |_ctx: Ctx, _req: Empty| async move {
            if true {
                panic!("boom");
            }
            Ok(())
        });
        r
    }

    #[tokio::test]
    async fn envelope_ok_and_project_scoping() {
        let s = Services::for_tests();
        let r = router();
        let v = r.dispatch(&s, "test:echo", true, json!({ "text": "a", "times": 2, "projectId": "p_1" })).await;
        assert_eq!(v, json!({ "ok": true, "data": { "text": "aa", "project": "p_1" } }));
        let v = r.dispatch(&s, "test:echo", true, json!({ "text": "a" })).await;
        assert_eq!(v["data"]["project"], "default");
    }

    #[tokio::test]
    async fn rejects_in_router_order() {
        let s = Services::for_tests();
        let r = router();
        assert_eq!(r.dispatch(&s, "nope:x", true, Value::Null).await["code"], "UNKNOWN_CHANNEL");
        assert_eq!(r.dispatch(&s, "test:echo", false, json!({ "text": "a" })).await["code"], "FORBIDDEN_ORIGIN");
        let big = "x".repeat(MAX_PAYLOAD_BYTES + 10);
        assert_eq!(r.dispatch(&s, "test:echo", true, json!({ "text": big })).await["code"], "PAYLOAD_TOO_LARGE");
        assert_eq!(r.dispatch(&s, "test:echo", true, json!({ "text": "a", "extra": 1 })).await["code"], "VALIDATION");
        assert_eq!(r.dispatch(&s, "test:echo", true, json!({ "text": 5 })).await["code"], "VALIDATION");
        assert_eq!(r.dispatch(&s, "test:echo", true, json!({ "text": "a", "projectId": "bad id!" })).await["code"], "VALIDATION");
    }

    #[tokio::test]
    async fn empty_requests_and_safe_mode() {
        let s = Services::for_tests();
        let r = router();
        assert_eq!(r.dispatch(&s, "test:write", true, Value::Null).await, json!({ "ok": true, "data": true }));
        assert_eq!(r.dispatch(&s, "test:write", true, json!({ "projectId": "x" })).await["ok"], true);
        assert_eq!(r.dispatch(&s, "test:write", true, json!({ "x": 1 })).await["code"], "VALIDATION");
        s.set_safe_mode(true);
        assert_eq!(r.dispatch(&s, "test:write", true, Value::Null).await["code"], "SAFE_MODE");
        assert_eq!(r.dispatch(&s, "test:echo", true, json!({ "text": "a" })).await["ok"], true);
    }

    #[tokio::test]
    async fn errors_are_redacted_and_panics_contained() {
        let s = Services::for_tests();
        let r = router();
        let v = r.dispatch(&s, "test:fail", true, Value::Null).await;
        assert_eq!(v["code"], "CONFLICT");
        assert!(!v["message"].as_str().unwrap().contains("ghp_"));
        let v = r.dispatch(&s, "test:panic", true, Value::Null).await;
        assert_eq!(v, json!({ "ok": false, "code": "INTERNAL", "message": "Internal error" }));
    }
}
