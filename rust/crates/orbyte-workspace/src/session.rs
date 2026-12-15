//! The open workspace per project and the `workspace:*` channels (twin of `src/main/workspace-session.ts` and its
//! wiring in `src/main/index.ts`). The renderer never sends an absolute path; the root comes only from the folder
//! picker (or the dev-only `ORBYTE_E2E_WORKSPACE` override) and is kept in `Services` roots.
use crate::policy::{js_len, open_workspace_root, WorkspacePolicy, MAX_REL_PATH};
use crate::watcher::{watch_workspace, WorkspaceWatcher};
use crate::workspace::{Hooks, PathHook, Workspace};
use orbyte_core::{AppError, AppResult, Ctx, Empty, ErrorCode, Perm, Router, Services};
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::json;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct WorkspaceInfo {
    pub name: String,
    pub root: String,
}

/// How `workspace:delete` reaches the trash. Tests replace the system trash so they do not fill the Recycle Bin.
#[derive(Clone, Default)]
pub enum TrashMode {
    #[default]
    System,
    Custom(PathHook),
    Disabled,
}

#[derive(Default)]
struct State {
    watchers: Mutex<HashMap<String, WorkspaceWatcher>>,
    trash: RwLock<TrashMode>,
}

fn state(s: &Services) -> Arc<State> {
    s.singleton("workspace:state", State::default)
}

pub fn set_trash_mode(s: &Services, mode: TrashMode) {
    *state(s).trash.write() = mode;
}

fn no_folder() -> AppError {
    AppError::new(ErrorCode::NoWorkspace, "No folder is open")
}

fn info_of(root: &Path) -> WorkspaceInfo {
    let root_s = root.to_string_lossy().into_owned();
    let name = root.file_name().map(|n| n.to_string_lossy().into_owned()).filter(|n| !n.is_empty()).unwrap_or_else(|| root_s.clone());
    WorkspaceInfo { name, root: root_s }
}

/// `workspace:current`: the open folder of this project, or null.
pub fn current(s: &Services, project_id: &str) -> Option<WorkspaceInfo> {
    s.root(project_id).map(|r| info_of(&r))
}

/// Starts or replaces the watcher of a project so it matches its current root.
fn sync_watcher(s: &Arc<Services>, project_id: &str) {
    let st = state(s);
    let mut w = st.watchers.lock();
    match s.root(project_id) {
        None => {
            w.remove(project_id);
        }
        Some(root) => {
            if w.get(project_id).map(|x| x.root() == root.as_path()).unwrap_or(false) {
                return;
            }
            let weak: Weak<Services> = Arc::downgrade(s);
            let id = project_id.to_string();
            let on_change = Arc::new(move || {
                if let Some(s) = weak.upgrade() {
                    s.emit("workspace:changed", json!({ "at": now_ms(), "projectId": id }));
                }
            });
            w.insert(project_id.to_string(), watch_workspace(&root, on_change));
        }
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Opens a folder for a project (canonicalized and vetted), starts its watcher. Other crates (project restore) use it.
pub fn open_root(s: &Arc<Services>, project_id: &str, dir: &Path) -> AppResult<WorkspaceInfo> {
    let root = open_workspace_root(dir)?;
    s.set_root(project_id, Some(root.clone()));
    sync_watcher(s, project_id);
    Ok(info_of(&root))
}

/// Closes the open folder of a project (no folder afterwards) and stops its watcher.
pub fn close(s: &Arc<Services>, project_id: &str) {
    s.set_root(project_id, None);
    state(s).watchers.lock().remove(project_id);
}

/// Dev/E2E only: open this folder instead of showing the picker. Ignored in release (packaged) builds.
pub fn e2e_workspace() -> Option<PathBuf> {
    if !cfg!(debug_assertions) {
        return None;
    }
    let v = std::env::var_os("ORBYTE_E2E_WORKSPACE").filter(|v| !v.is_empty())?;
    std::path::absolute(PathBuf::from(v)).ok()
}

/// The open workspace of this project, with the hooks the app provides (trash, reveal, log).
pub fn workspace(ctx: &Ctx) -> AppResult<Workspace> {
    let root = ctx.services.root(&ctx.project_id).ok_or_else(no_folder)?;
    sync_watcher(&ctx.services, &ctx.project_id);
    let trash: Option<PathHook> = match state(&ctx.services).trash.read().clone() {
        TrashMode::System => Some(Arc::new(|abs: &Path| trash::delete(abs).map_err(AppError::internal))),
        TrashMode::Custom(f) => Some(f),
        TrashMode::Disabled => None,
    };
    let shell = ctx.services.shell();
    let reveal: PathHook = Arc::new(move |abs: &Path| shell.reveal(abs));
    let hooks = Hooks { log: None, before_commit: None, trash, reveal: Some(reveal) };
    Ok(Workspace::new(WorkspacePolicy::new(root), hooks))
}

/// Runs blocking file work off the async threads.
async fn blocking<T: Send + 'static>(ctx: &Ctx, f: impl FnOnce(Workspace) -> AppResult<T> + Send + 'static) -> AppResult<T> {
    let ws = workspace(ctx)?;
    tokio::task::spawn_blocking(move || f(ws)).await.map_err(AppError::internal)?
}

// ---- requests ---------------------------------------------------------------------------------------------------

fn rel_path<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let s = String::deserialize(d)?;
    if js_len(&s) > MAX_REL_PATH {
        return Err(serde::de::Error::custom(format!("String must contain at most {MAX_REL_PATH} character(s)")));
    }
    Ok(s)
}

/// Required-but-nullable sha256 (`expectedHash: z.string().regex(/^[0-9a-f]{64}$/).nullable()`).
fn nullable_hash<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    let v = Option::<String>::deserialize(d)?;
    if let Some(h) = &v {
        if h.len() != 64 || !h.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
            return Err(serde::de::Error::custom("Invalid expectedHash"));
        }
    }
    Ok(v)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct PathReq {
    #[serde(deserialize_with = "rel_path")]
    path: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct WriteReq {
    #[serde(deserialize_with = "rel_path")]
    path: String,
    content: String,
    #[serde(deserialize_with = "nullable_hash")]
    expected_hash: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RenameReq {
    #[serde(deserialize_with = "rel_path")]
    from: String,
    #[serde(deserialize_with = "rel_path")]
    to: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct SearchReq {
    query: String,
    #[serde(default)]
    case_sensitive: Option<bool>,
}

#[derive(Serialize)]
struct Ok_ {
    ok: bool,
}
const OK: Ok_ = Ok_ { ok: true };

pub fn register(r: &mut Router) {
    r.add("workspace:open", Perm::Read, |ctx: Ctx, _: Empty| async move {
        let picked = match e2e_workspace() {
            Some(p) => Some(p),
            None => ctx.services.shell().pick_folder().await,
        };
        let Some(dir) = picked else { return Ok(current(&ctx.services, &ctx.project_id)) };
        let (s, id) = (ctx.services.clone(), ctx.project_id.clone());
        tokio::task::spawn_blocking(move || open_root(&s, &id, &dir).map(Some)).await.map_err(AppError::internal)?
    });
    r.add("workspace:current", Perm::Read, |ctx: Ctx, _: Empty| async move { Ok(current(&ctx.services, &ctx.project_id)) });
    r.add("workspace:list", Perm::Read, |ctx: Ctx, q: PathReq| async move { blocking(&ctx, move |w| w.list(&q.path)).await });
    r.add("workspace:read", Perm::Read, |ctx: Ctx, q: PathReq| async move { blocking(&ctx, move |w| w.read(&q.path)).await });
    r.add("workspace:readBinary", Perm::Read, |ctx: Ctx, q: PathReq| async move { blocking(&ctx, move |w| w.read_binary(&q.path)).await });
    r.add("workspace:write", Perm::Write, |ctx: Ctx, q: WriteReq| async move {
        if js_len(&q.content) > 1_000_000 {
            return Err(AppError::validation("Invalid request at content: String must contain at most 1000000 character(s)"));
        }
        blocking(&ctx, move |w| w.write(&q.path, &q.content, q.expected_hash.as_deref())).await
    });
    r.add("workspace:mkdir", Perm::Write, |ctx: Ctx, q: PathReq| async move { blocking(&ctx, move |w| w.mkdir(&q.path).map(|_| OK)).await });
    r.add("workspace:rename", Perm::Write, |ctx: Ctx, q: RenameReq| async move {
        blocking(&ctx, move |w| w.rename(&q.from, &q.to).map(|_| OK)).await
    });
    r.add("workspace:delete", Perm::Write, |ctx: Ctx, q: PathReq| async move { blocking(&ctx, move |w| w.remove(&q.path).map(|_| OK)).await });
    r.add("workspace:reveal", Perm::Read, |ctx: Ctx, q: PathReq| async move { blocking(&ctx, move |w| w.reveal(&q.path).map(|_| OK)).await });
    r.add("workspace:files", Perm::Read, |ctx: Ctx, _: Empty| async move { blocking(&ctx, |w| Ok(w.files())).await });
    r.add("workspace:search", Perm::Read, |ctx: Ctx, q: SearchReq| async move {
        let n = js_len(&q.query);
        if n < 1 || n > 200 {
            return Err(AppError::validation("Invalid request at query: query must be 1-200 characters"));
        }
        let cs = q.case_sensitive.unwrap_or(false);
        blocking(&ctx, move |w| Ok(w.search(&q.query, cs))).await
    });
}
