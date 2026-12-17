//! App services: the SQLite store (settings, secrets; same `orbyte.sqlite` and migrations as the Electron app),
//! DPAPI secrets, open projects, Settings > Storage, update check, tool status, usage cards, and the `app:*`,
//! `projects:*`, `settings:*`, `secrets:*`, `storage:*`, `usage:*` channels.
//!
//! The app crate calls, in order:
//! ```ignore
//! let h = orbyte_app_services::open(&user_data);
//! let services = Services::new(emitter, h.settings.clone(), h.secrets.clone(), user_data, resources);
//! orbyte_app_services::attach(&services, &h);   // safe mode, dialogs, getInfo state
//! orbyte_app_services::register(&mut router);
//! ```
//! Window and desktop actions go through `Shell::window` with these actions (the app crate implements them):
//! `"confirm"` `{type, message, detail, buttons:[yes, "Cancel"], defaultId, cancelId}` → `true` (or `{response:0}`)
//! when the first button was chosen; `"translucent"` `{on}` → `{applied}`; `"attention"` `{badge, flash, notify}`
//! (flash/notify only when the window is not focused); `"theme"` `"dark"|"light"|"system"`; `"quit"`.
pub mod catalog;
pub mod db;
pub mod diagnostics;
pub mod http;
pub mod limiter;
pub mod migrations;
pub mod projects;
pub mod secrets;
pub mod settings;
pub mod storage;
pub mod tools;
pub mod update;
pub mod usage;

use futures::future::BoxFuture;
use orbyte_core::redact;
use orbyte_core::{AppError, Ctx, Empty, ErrorCode, Perm, Router, SecretStore, Services, SettingsStore, DEFAULT_PROJECT_ID};
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};
use std::time::Instant;

pub use db::Db;
pub use secrets::{SecretAction, SecretRef, SecretService};
pub use settings::DbSettings;

/// What `open` returns: the stores to build `Services` with, plus safe-mode state.
#[derive(Clone)]
pub struct AppServicesHandles {
    pub settings: Arc<dyn SettingsStore>,
    pub secrets: Arc<dyn SecretStore>,
    /// The full secrets API (list with labels, store with a label, reveal by id).
    pub secret_service: Arc<SecretService>,
    pub safe_mode: bool,
    /// Full text for the log; `app:getInfo` shows it redacted and without local paths.
    pub safe_mode_reason: Option<String>,
    pub db: Db,
    pub schema_version: i64,
    pub backup_path: Option<PathBuf>,
    pub user_data: PathBuf,
}

impl AppServicesHandles {
    /// Closes the database (app exit, tests).
    pub fn close(&self) {
        *self.db.lock() = None;
    }
}

/// Opens `<user_data>/orbyte.sqlite` (migrating it, backups in `<user_data>/backups`) with OS encryption for secrets.
pub fn open(user_data: &Path) -> AppServicesHandles {
    open_with(user_data, secrets::os_encryptor(user_data))
}

pub fn open_with(user_data: &Path, enc: Arc<dyn secrets::Encryptor>) -> AppServicesHandles {
    let _ = std::fs::create_dir_all(user_data);
    let r = db::open_database(db::OpenOptions { file: user_data.join(db::DB_FILE), backups_dir: user_data.join(db::BACKUPS_DIR), migrations: None, now: None });
    if let Some(reason) = &r.safe_mode_reason {
        redact::log("error", &format!("Safe mode: {reason}"));
    }
    let db: Db = Arc::new(Mutex::new(r.db));
    let settings = Arc::new(DbSettings::new(db.clone()));
    let secret_service = Arc::new(SecretService::new(db.clone(), enc, Some(user_data.join(db::BACKUPS_DIR))));
    // Secrets saved in earlier runs are redacted from output from startup, not only after a reveal.
    secret_service.register_all();
    AppServicesHandles {
        settings,
        secrets: secret_service.clone(),
        secret_service,
        safe_mode: r.safe_mode,
        safe_mode_reason: r.safe_mode_reason,
        db,
        schema_version: r.version,
        backup_path: r.backup_path,
        user_data: user_data.to_path_buf(),
    }
}

type SettingsHook = Arc<dyn Fn(&Value, &Value) + Send + Sync>;
type Credentials = Arc<dyn Fn() -> BoxFuture<'static, Option<String>> + Send + Sync>;

/// Per-app state of this crate, reachable from handlers (`state(&services)`).
pub struct AppState {
    secrets: RwLock<Option<Arc<SecretService>>>,
    safe_mode_reason: RwLock<Option<String>>,
    pub version: RwLock<String>,
    pub startup_ms: RwLock<Option<u64>>,
    started: Instant,
    pub http: RwLock<Arc<dyn http::Http>>,
    pub exec: RwLock<Arc<dyn tools::Exec>>,
    pub resolve: RwLock<tools::Resolve>,
    pub browser_cache: RwLock<storage::BrowserCache>,
    pub claude_credentials: RwLock<Credentials>,
    pub claude: usage::ClaudeUsage,
    /// Called with (before, after) on every `settings:update` (e.g. the IDE bridge toggling with `ideBridge`).
    pub on_settings: RwLock<Vec<SettingsHook>>,
    attention: Mutex<(u32, u32, u32)>,
}

impl Default for AppState {
    fn default() -> Self {
        Self {
            secrets: RwLock::new(None),
            safe_mode_reason: RwLock::new(None),
            version: RwLock::new(env!("CARGO_PKG_VERSION").to_string()),
            startup_ms: RwLock::new(None),
            started: Instant::now(),
            http: RwLock::new(Arc::new(http::ReqwestHttp::default())),
            exec: RwLock::new(Arc::new(tools::RealExec)),
            resolve: RwLock::new(tools::real_resolve()),
            browser_cache: RwLock::new(storage::BrowserCache::default()),
            claude_credentials: RwLock::new(Arc::new(|| Box::pin(usage::read_claude_credentials()))),
            claude: usage::ClaudeUsage::default(),
            on_settings: RwLock::new(vec![]),
            attention: Mutex::new((0, 0, 0)),
        }
    }
}

impl AppState {
    pub fn secrets(&self) -> Option<Arc<SecretService>> {
        self.secrets.read().clone()
    }
}

pub fn state(services: &Services) -> Arc<AppState> {
    services.singleton("app-services:state", AppState::default)
}

/// Native yes/no through `Shell::window("confirm", ...)`. Anything but an explicit yes is a no.
pub fn confirm_dialog(services: &Services, message: &str, detail: &str, yes: &str) -> bool {
    let arg = json!({ "type": "question", "message": message, "detail": detail, "buttons": [yes, "Cancel"], "defaultId": 1, "cancelId": 1 });
    match services.shell().window("confirm", arg) {
        Ok(Value::Bool(b)) => b,
        Ok(v) => v.as_i64() == Some(0) || v.get("response").and_then(Value::as_i64) == Some(0),
        Err(_) => false,
    }
}

/// Wires this crate into the app's services: safe mode, the secret confirmation dialog, `app:getInfo` state.
pub fn attach(services: &Arc<Services>, h: &AppServicesHandles) {
    let st = state(services);
    *st.secrets.write() = Some(h.secret_service.clone());
    *st.safe_mode_reason.write() = h.safe_mode_reason.clone();
    if h.safe_mode {
        services.set_safe_mode(true);
    }
    let weak: Weak<Services> = Arc::downgrade(services);
    h.secret_service.set_confirm(Arc::new(move |action, label| {
        let Some(s) = weak.upgrade() else { return false };
        let (message, yes) = match action {
            SecretAction::Store => ("Save this secret in Orbyte?", "Save secret"),
            SecretAction::Delete => ("Delete this secret from Orbyte?", "Delete secret"),
        };
        confirm_dialog(&s, message, &format!("Label: {label}"), yes) // plain text; the label is bounded
    }));
}

// ---------- request / response types ----------

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WindowReq {
    action: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct OnReq {
    on: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AttentionReq {
    waiting: u32,
    done: u32,
    failed: u32,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DiagReq {
    #[serde(default)]
    renderer: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct DocsReq {
    page: DocsPage,
}

#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
enum DocsPage {
    ClaudeSetup,
    AgyCli,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct IdReq {
    id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct SecretStoreReq {
    label: String,
    provider_id: String,
    value: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CleanReq {
    ids: Vec<storage::CleanableId>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AppInfo {
    version: String,
    platform: &'static str,
    safe_mode: bool,
    safe_mode_reason: Option<String>,
    startup_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    test_run: Option<bool>,
    /// The window has no native buttons; the renderer draws them (`app:window`).
    #[serde(skip_serializing_if = "Option::is_none")]
    window_controls: Option<bool>,
}

#[derive(Serialize)]
struct UpdatePrepared {
    ready: bool,
    version: Option<String>,
    note: String,
}

/// The installer to run when Orbyte closes: only with "Download updates in the background" on, and only a ready
/// installer for a newer version whose file still matches the checked SHA-256.
pub fn installer_for_exit(services: &orbyte_core::Services, current: &str) -> Option<PathBuf> {
    let s = settings::normalize(&services.settings.get());
    if s.get("updateDownload").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    update::ready_installer(&services.user_data.join("updates"), current).map(|(_, p)| p)
}

/// The version string this build reports (for `installer_for_exit`).
pub fn app_version(services: &orbyte_core::Services) -> String {
    state(services).version.read().clone()
}

#[derive(Serialize)]
struct UpdateStarted {
    started: bool,
    note: String,
}

static UUID: once_cell::sync::Lazy<regex::Regex> =
    once_cell::sync::Lazy::new(|| regex::Regex::new(r"^(?i)(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$").unwrap());

fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

fn bounded(field: &str, s: &str, min: usize, max: usize) -> Result<(), AppError> {
    let n = js_len(s);
    if n < min || n > max {
        return Err(AppError::validation(format!("Invalid request at {field}: length must be {min}..{max}")));
    }
    Ok(())
}

fn clip(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, AppError> {
    tokio::task::spawn_blocking(f).await.map_err(AppError::internal)
}

fn public_reason(services: &Services, reason: &Option<String>) -> Option<String> {
    let r = reason.as_ref()?;
    let ud = services.user_data.to_string_lossy().into_owned();
    let red = redact::redact(r);
    Some(if ud.is_empty() { red } else { red.replace(&ud, "<userData>") })
}

fn test_run() -> bool {
    cfg!(debug_assertions) && std::env::var_os("ORBYTE_USER_DATA_DIR").is_some()
}

// ---------- registration ----------

pub fn register(r: &mut Router) {
    register_app(r);
    register_projects(r);
    register_settings(r);
    register_secrets(r);
    register_storage_usage(r);
}

fn register_app(r: &mut Router) {
    r.add("app:getInfo", Perm::Read, |ctx: Ctx, _: Empty| async move {
        let st = state(&ctx.services);
        let reason = st.safe_mode_reason.read().clone();
        let startup = (*st.startup_ms.read()).unwrap_or_else(|| st.started.elapsed().as_millis() as u64);
        let version = st.version.read().clone();
        Ok(AppInfo {
            version,
            platform: update::platform(),
            safe_mode: ctx.services.safe_mode(),
            safe_mode_reason: public_reason(&ctx.services, &reason),
            startup_ms: Some(startup),
            test_run: test_run().then_some(true),
            // The shell says whether the OS draws the window buttons (the Tauri window is frameless).
            window_controls: matches!(ctx.services.shell().window("controls", Value::Null), Ok(Value::Bool(true))).then_some(true),
        })
    });

    // Minimize / maximize / close from the renderer's own window buttons (frameless window).
    r.add("app:window", Perm::Write, |ctx: Ctx, req: WindowReq| async move {
        let action = match req.action.as_str() {
            "minimize" | "toggleMaximize" | "close" => req.action.as_str(),
            _ => return Err(AppError::validation("Invalid request at action: expected minimize, toggleMaximize or close")),
        };
        let ok = ctx.services.shell().window(action, Value::Null).is_ok();
        Ok(json!({ "ok": ok }))
    });

    // See-through window (Settings > Appearance): Windows 11 acrylic / macOS vibrancy, done by the app crate.
    r.add("app:setTranslucent", Perm::Write, |ctx: Ctx, req: OnReq| async move {
        let applied = match ctx.services.shell().window("translucent", json!({ "on": req.on })) {
            Ok(Value::Bool(b)) => b,
            Ok(v) => v.get("applied").and_then(Value::as_bool).unwrap_or(false),
            Err(e) => {
                redact::log("warn", &format!("Could not change the window material: {}", e.message));
                false
            }
        };
        Ok(json!({ "applied": applied }))
    });

    // Status-line counts from the renderer: badge, taskbar flash and a notification when a session starts waiting
    // while the window is in the background. Only numbers arrive; the text is fixed.
    r.add("app:attention", Perm::Write, |ctx: Ctx, req: AttentionReq| async move {
        if req.waiting > 999 || req.done > 999 || req.failed > 999 {
            return Err(AppError::validation("Invalid request: counts must be 0..999"));
        }
        let st = state(&ctx.services);
        let (grew, any_new) = {
            let mut a = st.attention.lock();
            let grew = req.waiting > a.0;
            let any_new = grew || req.done > a.1 || req.failed > a.2;
            *a = (req.waiting, req.done, req.failed);
            (grew, any_new)
        };
        let notify = grew.then(|| if req.waiting == 1 { "A session needs you.".to_string() } else { format!("{} sessions need you.", req.waiting) });
        let _ = ctx.services.shell().window("attention", json!({ "badge": req.waiting + req.done + req.failed, "flash": any_new, "notify": notify }));
        Ok(json!({ "ok": true }))
    });

    // Welcome screen: which command-line tools are on PATH (looked up only; nothing is run).
    r.add("app:checkTools", Perm::Read, |ctx: Ctx, _: Empty| async move {
        let resolve = state(&ctx.services).resolve.read().clone();
        Ok(json!({ "claude": resolve("claude").is_some(), "agy": resolve("agy").is_some(), "git": resolve("git").is_some() }))
    });

    r.add("app:toolStatus", Perm::Read, |ctx: Ctx, _: Empty| async move {
        let st = state(&ctx.services);
        let (resolve, exec) = (st.resolve.read().clone(), st.exec.read().clone());
        Ok(tools::read_tool_status(&resolve, exec.as_ref()).await)
    });

    r.add("app:openDocs", Perm::Read, |ctx: Ctx, req: DocsReq| async move {
        let url = match req.page {
            DocsPage::ClaudeSetup => "https://code.claude.com/docs/en/setup",
            DocsPage::AgyCli => "https://antigravity.google/docs/cli",
        };
        ctx.services.shell().open_external(url)?;
        Ok(json!({ "opened": true }))
    });

    // A redacted problem report the user reads and copies; nothing is sent.
    r.add("app:diagnostics", Perm::Read, |ctx: Ctx, req: DiagReq| async move {
        if req.renderer.len() > 50 || req.renderer.iter().any(|l| l.chars().count() > 2000) {
            return Err(AppError::validation("Invalid request at renderer"));
        }
        let version = state(&ctx.services).version.read().clone();
        let settings = settings::normalize(&ctx.services.settings.get());
        Ok(json!({ "text": diagnostics::report(&version, &ctx.services.user_data, &settings, &req.renderer) }))
    });

    r.add("app:checkUpdate", Perm::Read, |ctx: Ctx, _: Empty| async move {
        let st = state(&ctx.services);
        let (version, http) = (st.version.read().clone(), st.http.read().clone());
        Ok(update::check_for_update(&version, http.as_ref()).await)
    });

    // Background update (opt-in setting): download and verify the newer installer now; it runs when Orbyte closes.
    // Nothing is installed here and no dialog is shown.
    r.add("app:prepareUpdate", Perm::Write, |ctx: Ctx, _: Empty| async move {
        let on = settings::normalize(&ctx.services.settings.get()).get("updateDownload").and_then(Value::as_bool) == Some(true);
        if !on {
            return Ok(UpdatePrepared { ready: false, version: None, note: "Background download is off (Settings, Updates).".into() });
        }
        let st = state(&ctx.services);
        let (version, http) = (st.version.read().clone(), st.http.read().clone());
        let dir = ctx.services.user_data.join("updates");
        let Some((latest, asset)) = update::latest_installer(&version, http.as_ref()).await else {
            update::clear_ready(&dir);
            return Ok(UpdatePrepared { ready: false, version: None, note: "You have the latest version.".into() });
        };
        let d = dir.clone();
        let cur = version.clone();
        if let Some((v, _)) = blocking(move || update::ready_installer(&d, &cur)).await? {
            if v == latest {
                return Ok(UpdatePrepared { ready: true, version: Some(latest), note: "Ready: it installs when you close Orbyte.".into() });
            }
        }
        let Some(sha) = asset.sha256.clone() else {
            return Ok(UpdatePrepared { ready: false, version: Some(latest), note: "The release lists no checksum, so it was not downloaded.".into() });
        };
        match update::download_installer(&asset, &dir).await {
            Ok(file) => {
                let rec = update::ReadyUpdate { version: latest.clone(), file: file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(), sha256: sha };
                if let Err(e) = update::mark_ready(&dir, &rec) {
                    return Ok(UpdatePrepared { ready: false, version: Some(latest), note: clip(&format!("Downloaded, but could not be marked ready: {e}"), 300) });
                }
                Ok(UpdatePrepared { ready: true, version: Some(latest), note: "Downloaded and checked. It installs when you close Orbyte.".into() })
            }
            Err(e) => Ok(UpdatePrepared { ready: false, version: Some(latest), note: clip(&e, 300) }),
        }
    });

    // Install update: only on this click, only this repository's release installer, and only after a native yes.
    r.add("app:installUpdate", Perm::Write, |ctx: Ctx, _: Empty| async move {
        let st = state(&ctx.services);
        let (version, http) = (st.version.read().clone(), st.http.read().clone());
        let Some((latest, asset)) = update::latest_installer(&version, http.as_ref()).await else {
            return Ok(UpdateStarted { started: false, note: "No newer installer for this computer is in the latest release.".into() });
        };
        let detail = format!(
            "Downloads {} ({} MB) from github.com/{} and starts its installer. Orbyte closes when the installer starts.",
            asset.name,
            (asset.size as f64 / 1_048_576.0).round(),
            update::UPDATE_REPO
        );
        let services = ctx.services.clone();
        let message = format!("Install Orbyte {latest}?");
        let yes = blocking(move || confirm_dialog(&services, &message, &detail, "Download and install")).await?;
        if !yes {
            return Ok(UpdateStarted { started: false, note: "Cancelled.".into() });
        }
        // A background download that is ready for this version (and still matches its checksum) is used as is.
        let dir = ctx.services.user_data.join("updates");
        let (d, cur) = (dir.clone(), version.clone());
        let ready = blocking(move || update::ready_installer(&d, &cur)).await?.filter(|(v, _)| *v == latest).map(|(_, p)| p);
        let file = match ready {
            Some(f) => f,
            None => match update::download_installer(&asset, &dir).await {
                Ok(f) => f,
                Err(e) => return Ok(UpdateStarted { started: false, note: clip(&e, 300) }),
            },
        };
        update::clear_ready_record(&dir);
        // std, not orbyte_core::process::command: that one kills the child when its handle is dropped, and the
        // installer must outlive this handler and Orbyte itself.
        let spawned = update::start_installer(&file, false);
        if let Err(e) = spawned {
            return Ok(UpdateStarted { started: false, note: clip(&format!("Downloaded to {}, but it could not be started: {e}", file.display()), 300) });
        }
        let services = ctx.services.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
            let _ = services.shell().window("quit", Value::Null);
        });
        Ok(UpdateStarted { started: true, note: format!("Started the {latest} installer.") })
    });
}

fn changed(ctx: &Ctx) {
    ctx.emit("projects:changed", json!({ "at": db::now_ms() }));
}

fn register_projects(r: &mut Router) {
    r.add("projects:list", Perm::Read, |ctx: Ctx, _: Empty| async move {
        let reg = projects::registry(&ctx.services);
        reg.save_open_projects(&ctx.services);
        Ok(reg.list().iter().map(|id| reg.summary(&ctx.services, id)).collect::<Vec<_>>())
    });

    // No cap on open projects: each one costs only its own agents/terminals, which are created on demand.
    r.add("projects:open", Perm::Write, |ctx: Ctx, _: Empty| async move {
        let id = projects::registry(&ctx.services).open_new();
        changed(&ctx);
        Ok(projects::ProjectSummary { id, name: None, agents: 0, terminals: 0, preview_active: false })
    });

    r.add("projects:close", Perm::Write, |ctx: Ctx, req: IdReq| async move {
        if !orbyte_core::router::valid_project_id(&req.id) {
            return Err(AppError::validation("Invalid request at id: invalid project id"));
        }
        let reg = projects::registry(&ctx.services);
        if req.id == DEFAULT_PROJECT_ID {
            // The first project stays registered (the app always has one); closing it stops its processes and its folder.
            reg.shutdown_project(&req.id).await;
            ctx.services.set_root(&req.id, None);
            changed(&ctx);
            return Ok(json!({ "closed": true }));
        }
        let closed = reg.remove(&req.id).await;
        if closed {
            ctx.services.set_root(&req.id, None);
        }
        changed(&ctx);
        Ok(json!({ "closed": closed }))
    });
}

fn register_settings(r: &mut Router) {
    r.add("settings:get", Perm::Read, |ctx: Ctx, _: Empty| async move { Ok(settings::normalize(&ctx.services.settings.get())) });

    // `null` arrives as `None` (and is refused, like `SettingsPatch.parse(null)`); `{}` is an empty patch.
    r.add("settings:update", Perm::Write, |ctx: Ctx, patch: Option<Map<String, Value>>| async move {
        let Some(patch) = patch else { return Err(AppError::validation("Invalid request: expected object")) };
        let valid = settings::validate_patch(&patch)?;
        let before = settings::normalize(&ctx.services.settings.get());
        let next = settings::normalize(&ctx.services.settings.update(valid)?);
        let _ = ctx.services.shell().window("theme", next["theme"].clone());
        let hooks = state(&ctx.services).on_settings.read().clone();
        for h in hooks {
            h(&before, &next);
        }
        Ok(next)
    });
}

fn secret_service(ctx: &Ctx) -> Option<Arc<SecretService>> {
    state(&ctx.services).secrets()
}

fn register_secrets(r: &mut Router) {
    r.add("secrets:status", Perm::Read, |ctx: Ctx, _: Empty| async move {
        let available = match secret_service(&ctx) {
            Some(s) => blocking(move || s.status()).await?,
            None => false,
        };
        Ok(json!({ "available": available }))
    });

    r.add("secrets:list", Perm::Read, |ctx: Ctx, _: Empty| async move { Ok(secret_service(&ctx).map(|s| s.list()).unwrap_or_default()) });

    r.add("secrets:store", Perm::Write, |ctx: Ctx, req: SecretStoreReq| async move {
        let label = req.label.trim().to_string();
        let provider = req.provider_id.trim().to_string();
        bounded("label", &label, 1, 100)?;
        bounded("providerId", &provider, 1, 100)?;
        bounded("value", &req.value, 1, 16_384)?;
        let Some(s) = secret_service(&ctx) else { return Err(AppError::new(ErrorCode::SafeMode, "Secrets cannot be saved in safe mode")) };
        blocking(move || s.store(&label, &provider, &req.value)).await?
    });

    r.add("secrets:delete", Perm::Write, |ctx: Ctx, req: IdReq| async move {
        if !UUID.is_match(&req.id) {
            return Err(AppError::validation("Invalid request at id: invalid UUID"));
        }
        let Some(s) = secret_service(&ctx) else { return Err(AppError::new(ErrorCode::SafeMode, "Secrets cannot be deleted in safe mode")) };
        let deleted = blocking(move || s.remove(&req.id)).await??;
        Ok(json!({ "deleted": deleted }))
    });
}

fn storage_of(ctx: &Ctx) -> storage::Storage {
    storage::Storage { user_data: ctx.services.user_data.clone(), browser_cache: state(&ctx.services).browser_cache.read().clone() }
}

fn register_storage_usage(r: &mut Router) {
    r.add("storage:usage", Perm::Read, |ctx: Ctx, _: Empty| async move {
        let s = storage_of(&ctx);
        blocking(move || s.usage()).await
    });

    r.add("storage:clean", Perm::Write, |ctx: Ctx, req: CleanReq| async move {
        if req.ids.is_empty() || req.ids.len() > 4 {
            return Err(AppError::validation("Invalid request at ids: 1 to 4 areas"));
        }
        let s = storage_of(&ctx);
        blocking(move || s.clean(&req.ids)).await
    });

    // Plan, models and efforts each agent CLI offers the signed-in account (per-step pickers in Missions).
    r.add("providers:catalog", Perm::Read, |ctx: Ctx, _: Empty| async move {
        let st = state(&ctx.services);
        let (resolve, exec) = (st.resolve.read().clone(), st.exec.read().clone());
        Ok(catalog::read_agent_catalog(&resolve, exec.as_ref()).await)
    });

    r.add("usage:agy", Perm::Read, |ctx: Ctx, _: Empty| async move {
        let st = state(&ctx.services);
        let (resolve, exec) = (st.resolve.read().clone(), st.exec.read().clone());
        Ok(usage::read_agy_quota(&resolve, exec.as_ref()).await)
    });

    r.add("usage:claude", Perm::Write, |ctx: Ctx, _: Empty| async move {
        let st = state(&ctx.services);
        let (creds, http) = (st.claude_credentials.read().clone(), st.http.read().clone());
        let c = creds().await;
        Ok(st.claude.read(c, http.as_ref(), db::now_ms()).await)
    });
}

#[cfg(test)]
mod tests;
