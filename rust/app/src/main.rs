//! Orbyte desktop app: a Tauri 2 shell over the Rust backend. The renderer (the same React build Electron loads,
//! `npm run build` → `out/renderer`) talks to the backend only through `window.orbyte` (see `shim.rs`), which calls
//! the single `ipc` command below; that command checks the calling webview and its origin, then hands the request to
//! `orbyte_core::Router`. Backend events reach the renderer through an allowlisted Tauri emitter.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod e2e;
mod hooks;
mod shell;
mod shim;
mod views;
#[cfg(windows)]
mod webview2;
mod window;

use orbyte_core::{Emitter, Router, Services};
use serde_json::Value;
use std::collections::HashSet;
use std::sync::Arc;
use tauri::webview::{NewWindowResponse, PermissionKind, PermissionResponse};
use tauri::{AppHandle, Emitter as _, EventTarget, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};

struct AppState {
    services: Arc<Services>,
    router: Router,
    origins: Vec<String>,
}

/// COORDINATOR: every area crate's `register(r)` goes here. Only orbyte-web is wired in this crate so far.
fn register_all(r: &mut Router) {
    orbyte_web::register(r);
    orbyte_app_services::register(r);
    orbyte_workspace::register(r);
    orbyte_git::register(r);
    orbyte_agents::register(r);
    orbyte_context::register(r);
    orbyte_tools::register(r);
}

/// COORDINATOR: background work of every area crate (call inside the tokio runtime).
fn init_all(services: &Arc<Services>) {
    orbyte_web::init(services);
    orbyte_workspace::init(services);
    orbyte_git::init(services);
    orbyte_agents::init(services);
    orbyte_context::init(services);
    services.set_models(orbyte_agents::model_runner(services));
    hooks::install(services);
}

/// Forwards only contract events, and only to the main webview.
struct TauriEmitter {
    app: AppHandle,
    allowed: HashSet<String>,
}

impl Emitter for TauriEmitter {
    fn emit(&self, event: &str, payload: Value) {
        if self.allowed.contains(event) {
            let _ = self.app.emit_to(EventTarget::webview_window("main"), event, payload);
        }
    }
}

/// The renderer's only way into the backend. Child webviews (web pages) and foreign origins get PERMISSION_DENIED
/// from the router (origin_ok = false), whatever channel they name.
#[tauri::command]
async fn ipc(webview: tauri::Webview, state: tauri::State<'_, AppState>, channel: String, arg: Option<Value>) -> Result<Value, ()> {
    let origin_ok = webview.label() == "main" && webview.url().ok().and_then(|u| window::origin_of(u.as_str())).is_some_and(|o| state.origins.contains(&o));
    Ok(state.router.dispatch(&state.services, &channel, origin_ok, arg.unwrap_or(Value::Null)).await)
}

fn main() {
    let contract = shim::contract();
    let script = if e2e::enabled() { shim::init_script_e2e(&contract) } else { shim::init_script(&contract) };
    let events: HashSet<String> = contract.events.into_iter().collect();
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![ipc, e2e::e2e])
        .setup(move |app| {
            let handle = app.handle().clone();
            // Same folder the Electron app used (%APPDATA%/orbyte-ide), so projects, settings and sign-ins carry over.
            // ORBYTE_USER_DATA_DIR points tests at a throwaway folder (same variable as the Electron build).
            let user_data = match std::env::var_os("ORBYTE_USER_DATA_DIR") {
                Some(p) => std::path::PathBuf::from(p),
                None => app.path().app_data_dir()?.parent().map(|p| p.join("orbyte-ide")).unwrap_or(app.path().app_data_dir()?),
            };
            std::fs::create_dir_all(&user_data)?;
            let resources = app.path().resource_dir().unwrap_or_else(|_| user_data.clone());
            let emitter = Arc::new(TauriEmitter { app: handle.clone(), allowed: events });
            // Settings and secrets live in the same orbyte.sqlite the Electron app used.
            let handles = orbyte_app_services::open(&user_data);
            let services = Services::new(emitter, handles.settings.clone(), handles.secrets.clone(), user_data.clone(), resources);
            services.set_shell(Arc::new(shell::TauriShell { app: handle.clone() }));
            orbyte_app_services::attach(&services, &handles);
            orbyte_web::set_views(&services, views::TauriViews::new(handle.clone(), user_data.clone()));
            let mut router = Router::new();
            register_all(&mut router);
            let dev_url = std::env::var("ORBYTE_DEV_URL").ok();
            let origins = window::allowed_origins(cfg!(dev), dev_url.as_deref());
            tauri::async_runtime::block_on(async { init_all(&services) });
            app.manage(AppState { services, router, origins: origins.clone() });

            let (r, g, b) = window::rgb(window::window_colors(true).0);
            let nav_origins = origins.clone();
            let mic_origins = origins;
            let main = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("Orbyte")
                .inner_size(window::WIDTH, window::HEIGHT)
                .min_inner_size(window::MIN_WIDTH, window::MIN_HEIGHT)
                .theme(Some(tauri::Theme::Dark))
                .background_color(tauri::window::Color(r, g, b, 255))
                .initialization_script(&script)
                .on_navigation(move |u| window::origin_of(u.as_str()).is_some_and(|o| nav_origins.contains(&o)))
                .on_new_window(|_u, _f| NewWindowResponse::Deny)
                .on_download(|_wv, _e| false)
                // Dictation needs the microphone on the app's own page; nothing else is granted.
                .on_permission_request(move |wv, kind| {
                    let own = wv.url().ok().and_then(|u| window::origin_of(u.as_str())).is_some_and(|o| mic_origins.contains(&o));
                    if own && matches!(kind, PermissionKind::Microphone) { PermissionResponse::Allow } else { PermissionResponse::Deny }
                })
                .disable_drag_drop_handler();
            // Tests get a fresh page store (localStorage etc.) next to their throwaway user data.
            let main = match std::env::var_os("ORBYTE_USER_DATA_DIR") {
                Some(_) => main.data_directory(user_data.join("webviews").join("main")),
                None => main,
            };
            let main = main.build()?;
            let h2 = handle.clone();
            main.on_window_event(move |e| {
                if let WindowEvent::Destroyed = e {
                    h2.exit(0);
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to start Orbyte");
    app.run(|app, e| {
        if let RunEvent::Exit = e {
            let services = app.state::<AppState>().services.clone();
            tauri::async_runtime::block_on(async move {
                // Like Electron's before-quit: no terminal shell or agent run outlives the app.
                let _ = tokio::time::timeout(std::time::Duration::from_secs(5), orbyte_workspace::pty::kill_everything(&services)).await;
                let _ = tokio::time::timeout(std::time::Duration::from_secs(5), orbyte_agents::cancel_all(&services)).await;
                let _ = tokio::time::timeout(std::time::Duration::from_secs(5), orbyte_web::shutdown(&services)).await;
            });
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unregistered() -> Vec<String> {
        let mut r = Router::new();
        register_all(&mut r);
        shim::contract().channels.into_iter().filter(|c| !r.has(c)).collect()
    }

    #[test]
    fn router_serves_only_contract_channels_and_all_web_ones() {
        let mut r = Router::new();
        register_all(&mut r);
        let c = shim::contract().channels;
        for ch in r.channels() {
            assert!(c.iter().any(|x| x == ch), "{ch} is not in channels.json");
        }
        let missing = unregistered();
        for p in ["preview:", "chrome:", "web:", "ide:", "browser:"] {
            assert!(!missing.iter().any(|m| m.starts_with(p)), "{missing:?}");
        }
    }

    /// Every channel of the renderer contract has a Rust handler.
    #[test]
    fn every_contract_channel_is_registered() {
        let missing = unregistered();
        assert!(missing.is_empty(), "{} unregistered channels: {missing:?}", missing.len());
    }
}
