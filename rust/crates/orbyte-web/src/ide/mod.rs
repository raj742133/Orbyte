//! Claude Code IDE bridge: protocol, lock file, server, and the `ide:*` channels (port of `src/main/ide-bridge/*` and
//! the `ide:*` handlers in index.ts).
pub mod lock_file;
pub mod protocol;
pub mod server;

use futures::FutureExt;
use orbyte_core::{AppError, AppResult, Ctx, Empty, ErrorCode, Perm, Router, Services};
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::{json, Value};
use server::{BridgeOptions, IdeBridge, IdeStatus, Located};
use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

const MAX_READ_BYTES: u64 = 4 * 1024 * 1024;

/// Path as shown to tools: no `\\?\` prefix.
pub fn plain(p: &Path) -> PathBuf {
    let s = p.to_string_lossy();
    match s.strip_prefix(r"\\?\") {
        Some(rest) if !rest.starts_with("UNC\\") => PathBuf::from(rest),
        _ => p.to_path_buf(),
    }
}

fn canonical(p: &Path) -> Option<PathBuf> {
    std::fs::canonicalize(p).ok().map(|c| plain(&c))
}

/// Lexical normalisation (`a/b/../c` → `a/c`) of an absolute path.
fn normalize(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn key(p: &Path) -> String {
    let s = p.to_string_lossy().replace('\\', "/");
    let s = s.trim_end_matches('/').to_string();
    if cfg!(windows) {
        s.to_lowercase()
    } else {
        s
    }
}

fn outside() -> AppError {
    AppError::path_rejected("The file is not inside a folder open in Orbyte")
}

/// Write rules for a workspace-relative path: no `..`, no `.git`, no links or junctions on the way.
fn check_write_path(root: &Path, rel: &str) -> AppResult<PathBuf> {
    let mut cur = root.to_path_buf();
    for part in rel.split('/') {
        if part.is_empty() || part == "." || part == ".." {
            return Err(outside());
        }
        if part.eq_ignore_ascii_case(".git") {
            return Err(AppError::path_rejected("Files inside .git cannot be changed"));
        }
        cur.push(part);
        if let Ok(m) = std::fs::symlink_metadata(&cur) {
            if m.file_type().is_symlink() {
                return Err(AppError::path_rejected("Links and junctions are not followed"));
            }
        }
    }
    Ok(cur)
}

fn read_text(p: &Path) -> AppResult<Option<String>> {
    match std::fs::metadata(p) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
        Ok(m) if !m.is_file() => Err(AppError::path_rejected("Not a file")),
        Ok(m) if m.len() > MAX_READ_BYTES => Err(AppError::new(ErrorCode::TooLarge, "File is too large")),
        Ok(_) => {
            let b = std::fs::read(p)?;
            String::from_utf8(b).map(Some).map_err(|_| AppError::new(ErrorCode::Binary, "Binary files cannot be shown"))
        }
    }
}

/// Maps an absolute path from the CLI to an open project (longest matching root wins), under the write rules.
pub fn locate_for_diff(abs: &str, roots: &HashMap<String, PathBuf>) -> AppResult<Located> {
    let p = Path::new(abs);
    if !p.is_absolute() {
        return Err(outside());
    }
    let full = normalize(p);
    let fk = key(&full);
    let mut hits: Vec<(String, PathBuf, String)> = roots
        .iter()
        .filter_map(|(id, r)| {
            let r = canonical(r).unwrap_or_else(|| r.clone());
            let rk = key(&r);
            fk.strip_prefix(&rk).filter(|rest| rest.starts_with('/')).map(|_| (id.clone(), r.clone(), rk))
        })
        .collect();
    hits.sort_by_key(|h| std::cmp::Reverse(h.2.len()));
    let (id, root, rk) = hits.into_iter().next().ok_or_else(outside)?;
    let rel = full.to_string_lossy().replace('\\', "/")[rk.len()..].trim_start_matches('/').to_string();
    if rel.is_empty() {
        return Err(outside());
    }
    let file = check_write_path(&root, &rel)?;
    Ok(Located { project_id: id, path: rel, base: read_text(&file)? })
}

/// `RelPath` of the renderer contract.
pub fn valid_rel_path(p: &str) -> bool {
    let b = p.as_bytes();
    !p.is_empty() && p.chars().count() <= 1024 && !(b[0] == b'/' || b[0] == b'\\' || (b.len() > 1 && b[1] == b':' && b[0].is_ascii_alphabetic())) && !p.split(['/', '\\']).any(|s| s == "..") && !p.contains('\0')
}

/// Absolute path (canonical) and text of a workspace file, for selection notifications.
pub fn resolve_for_selection(root: &Path, rel: &str) -> AppResult<(String, String)> {
    if !valid_rel_path(rel) {
        return Err(AppError::path_rejected("Use a path inside the project."));
    }
    let croot = canonical(root).ok_or_else(AppError::no_workspace)?;
    let full = canonical(&croot.join(rel)).ok_or_else(|| AppError::not_found("File not found"))?;
    if !key(&full).starts_with(&format!("{}/", key(&croot))) {
        return Err(outside());
    }
    let text = read_text(&full)?.ok_or_else(|| AppError::not_found("File not found"))?;
    Ok((full.to_string_lossy().into_owned(), text))
}

struct Holder(Arc<IdeBridge>);
struct Synced(Mutex<Option<bool>>);

/// The app-wide bridge (lock files in the real `~/.claude/ide`, or `ORBYTE_IDE_LOCK_DIR` for test runs).
pub fn bridge(services: &Arc<Services>) -> Arc<IdeBridge> {
    let s = Arc::downgrade(services);
    let user_data = services.user_data.clone();
    services
        .singleton("ide:bridge", move || {
            let (s1, s2, s3, s4) = (s.clone(), s.clone(), s.clone(), s.clone());
            Holder(IdeBridge::new(BridgeOptions {
                lock_dir: std::env::var_os("ORBYTE_IDE_LOCK_DIR").map(PathBuf::from).unwrap_or_else(lock_file::default_lock_dir),
                ledger_file: user_data.join("ide-locks.json"),
                version: env!("CARGO_PKG_VERSION").to_string(),
                workspace_folders: Arc::new(move || {
                    let mut v: Vec<String> = s1.upgrade().map(|s| s.roots().values().map(|p| p.to_string_lossy().into_owned()).collect()).unwrap_or_default();
                    v.sort();
                    v
                }),
                locate: Arc::new(move |abs: String| {
                    let roots = s2.upgrade().map(|s| s.roots()).unwrap_or_default();
                    async move { locate_for_diff(&abs, &roots) }.boxed()
                }),
                on_diff: Arc::new(move |e| {
                    if let Some(s) = s3.upgrade() {
                        s.emit("ide:diff", e);
                    }
                }),
                on_status: Arc::new(move |_| {
                    if let Some(s) = s4.upgrade() {
                        let st = status(&s);
                        s.emit("ide:status-changed", serde_json::to_value(st).unwrap_or(Value::Null));
                    }
                }),
                refresh: Duration::from_secs(3),
            }))
        })
        .0
        .clone()
}

fn wanted(s: &Services) -> bool {
    !s.safe_mode() && s.setting("ideBridge") == Value::Bool(true)
}

/// What the renderer sees: off in safe mode or when the Settings switch is off.
pub fn status(s: &Arc<Services>) -> IdeStatus {
    if !wanted(s) {
        return IdeStatus { enabled: false, port: None, clients: 0, error: None };
    }
    bridge(s).status()
}

/// Starts or stops the bridge to match the `ideBridge` setting and safe mode.
pub async fn sync(s: &Arc<Services>) {
    let on = wanted(s);
    let prev = {
        let st = s.singleton("ide:synced", || Synced(Mutex::new(None)));
        let mut g = st.0.lock();
        let p = *g;
        *g = Some(on);
        p
    };
    if prev == Some(on) {
        return;
    }
    let b = bridge(s);
    if on {
        if let Err(e) = b.start().await {
            orbyte_core::redact::log("warn", &format!("IDE bridge did not start: {}", e.message));
        }
    } else {
        b.stop().await;
    }
}

/// Watches the setting (it is changed through `settings:update`, owned by another crate) once a second.
pub fn init(services: &Arc<Services>) {
    let w = Arc::downgrade(services);
    crate::browser::spawn(async move {
        loop {
            let Some(s) = w.upgrade() else { return };
            sync(&s).await;
            drop(s);
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    });
}

fn need(s: &Arc<Services>) -> AppResult<Arc<IdeBridge>> {
    if status(s).port.is_none() {
        return Err(AppError::not_found("The Claude Code bridge is off."));
    }
    Ok(bridge(s))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct SelReq {
    path: String,
    #[serde(default)]
    start_line: Option<usize>,
    #[serde(default)]
    end_line: Option<usize>,
}
impl SelReq {
    fn check(&self) -> AppResult<()> {
        if !valid_rel_path(&self.path) {
            return Err(AppError::validation("Invalid request at path: Use a path inside the project."));
        }
        let ok = |n: Option<usize>| n.map(|n| (1..=1_000_000).contains(&n)).unwrap_or(true);
        if !ok(self.start_line) || !ok(self.end_line) || self.start_line.is_some() != self.end_line.is_some() || matches!((self.start_line, self.end_line), (Some(a), Some(b)) if b < a) {
            return Err(AppError::validation("Give both lines, end at or after start"));
        }
        Ok(())
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct IdReq {
    id: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DecideReq {
    id: String,
    decision: String,
    #[serde(default)]
    keep: Option<Vec<usize>>,
}

fn check_uuid(id: &str) -> AppResult<()> {
    uuid::Uuid::parse_str(id).map(|_| ()).map_err(|_| AppError::validation("Invalid request at id: invalid uuid"))
}

pub fn register(r: &mut Router) {
    r.add("ide:status", Perm::Read, |ctx: Ctx, _: Empty| async move { Ok(status(&ctx.services)) });
    r.add("ide:selection", Perm::Read, |ctx: Ctx, req: SelReq| async move {
        req.check()?;
        if status(&ctx.services).clients == 0 {
            return Ok(json!({ "sent": 0 }));
        }
        let (abs, content) = resolve_for_selection(&ctx.root()?, &req.path)?;
        Ok(json!({ "sent": need(&ctx.services)?.selection_changed(server::selection_params(&abs, &content, req.start_line, req.end_line)) }))
    });
    r.add("ide:atMention", Perm::Read, |ctx: Ctx, req: SelReq| async move {
        req.check()?;
        if status(&ctx.services).clients == 0 {
            return Ok(json!({ "sent": 0 }));
        }
        let (abs, _) = resolve_for_selection(&ctx.root()?, &req.path)?;
        let mut p = json!({ "filePath": abs });
        if let (Some(a), Some(b)) = (req.start_line, req.end_line) {
            p["lineStart"] = json!(a - 1);
            p["lineEnd"] = json!(b - 1);
        }
        Ok(json!({ "sent": need(&ctx.services)?.at_mentioned(p) }))
    });
    r.add("ide:pending", Perm::Read, |ctx: Ctx, _: Empty| async move {
        if status(&ctx.services).port.is_none() {
            return Ok(vec![]);
        }
        Ok(bridge(&ctx.services).pending())
    });
    r.add("ide:diffPreview", Perm::Read, |ctx: Ctx, req: IdReq| async move {
        check_uuid(&req.id)?;
        need(&ctx.services)?.preview(&req.id)
    });
    r.add("ide:diffDecide", Perm::Write, |ctx: Ctx, req: DecideReq| async move {
        check_uuid(&req.id)?;
        let accept = match req.decision.as_str() {
            "accept" => true,
            "reject" => false,
            _ => return Err(AppError::validation("Invalid request at decision")),
        };
        if let Some(k) = &req.keep {
            if k.is_empty() || k.len() > 10_000 || k.iter().any(|i| *i > 10_000) {
                return Err(AppError::validation("Invalid request at keep"));
            }
        }
        need(&ctx.services)?.decide(&req.id, accept, req.keep.as_deref())?;
        Ok(Value::Null)
    });
}
