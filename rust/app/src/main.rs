//! Orbyte desktop app: a Tauri 2 shell over the Rust backend. The renderer (the same React build Electron loads,
//! `npm run build` → `out/renderer`) talks to the backend only through `window.orbyte` (see `shim.rs`), which calls
//! the single `ipc` command below; that command checks the calling webview and its origin, then hands the request to
//! `orbyte_core::Router`. Backend events reach the renderer through an allowlisted Tauri emitter.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod e2e;
mod notify;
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
    // `orbyte --mcp-memory [--root <folder>]`: project memory as a stdio MCP server for any agent (no window).
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--mcp-memory") {
        // Same folder the app uses: ORBYTE_USER_DATA_DIR, else %APPDATA%/orbyte-ide.
        let user_data = std::env::var_os("ORBYTE_USER_DATA_DIR").map(std::path::PathBuf::from).or_else(|| std::env::var_os("APPDATA").map(|a| std::path::PathBuf::from(a).join("orbyte-ide"))).unwrap_or_default();
        std::process::exit(orbyte_context::mcp_memory::run_stdio(&args, &user_data));
    }
    let e2e_port = e2e::take_cdp_port();
    let contract = shim::contract();
    let script = if e2e::enabled() { shim::init_script_e2e(&contract) } else { shim::init_script(&contract) };
    let events: HashSet<String> = contract.events.into_iter().collect();
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        // No link-click script: by default the plugin injects one into every webview, browser tabs included, that
        // cancels target=_blank / Ctrl / Shift link clicks and asks the system browser to open them (which a tab page
        // may not do), so such links did nothing. The app's own UI opens no new windows (same as Electron).
        .plugin(tauri_plugin_opener::Builder::new().open_js_links_on_click(false).build())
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
            orbyte_app_services::diagnostics::install_panic_hook(&user_data);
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
            // Dev builds (no custom-protocol feature, `npm run dev:tauri`) load the UI from the Vite server in
            // tauri.conf.json's devUrl; release builds ignore it and allow only the app's own origin.
            let dev_url = app.config().build.dev_url.as_ref().map(|u| u.to_string());
            let origins = window::allowed_origins(cfg!(dev), dev_url.as_deref());
            tauri::async_runtime::block_on(async { init_all(&services) });
            app.manage(AppState { services, router, origins: origins.clone() });

            let (r, g, b) = window::rgb(window::window_colors(true).0);
            let nav_origins = origins.clone();
            let mic_origins = origins;
            let main = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("Orbyte")
                // Frameless like Electron's hidden title bar: the top bar drags the window (CSS app-region, enabled
                // in WebView2 below) and the renderer draws the window buttons (AppInfo.windowControls).
                .decorations(!cfg!(windows))
                .shadow(true)
                // Transparent window, painted opaque by the background colour below until the user turns on
                // translucency (shell.rs "translucent": acrylic material + a see-through page background).
                .transparent(cfg!(windows))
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
            // UI tests drive the main window over its own DevTools port (debug builds; its own folder above).
            let main = match e2e_port {
                Some(p) if std::env::var_os("ORBYTE_USER_DATA_DIR").is_some() => {
                    main.additional_browser_args(&format!("--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --remote-debugging-port={p}"))
                }
                _ => main,
            };
            let main = main.build()?;
            #[cfg(windows)]
            webview2::enable_drag_regions(main.as_ref());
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
            let after = services.clone();
            tauri::async_runtime::block_on(async move {
                // Like Electron's before-quit: no terminal shell or agent run outlives the app.
                let _ = tokio::time::timeout(std::time::Duration::from_secs(5), orbyte_workspace::pty::kill_everything(&services)).await;
                let _ = tokio::time::timeout(std::time::Duration::from_secs(5), orbyte_agents::cancel_all(&services)).await;
                let _ = tokio::time::timeout(std::time::Duration::from_secs(5), orbyte_web::shutdown(&services)).await;
            });
            // Background update (opt-in): a downloaded, checksum-verified installer runs silently once Orbyte is gone.
            // The installer waits for orbyte.exe to be released before replacing it.
            if let Some(installer) = orbyte_app_services::installer_for_exit(&after, &orbyte_app_services::app_version(&after)) {
                let _ = orbyte_app_services::update::start_installer(&installer, true);
            }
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

    struct ConfirmShell;
    #[async_trait::async_trait]
    impl orbyte_core::Shell for ConfirmShell {
        async fn pick_folder(&self) -> Option<std::path::PathBuf> {
            None
        }
        fn open_external(&self, _: &str) -> Result<(), orbyte_core::AppError> {
            Ok(())
        }
        fn reveal(&self, _: &std::path::Path) -> Result<(), orbyte_core::AppError> {
            Ok(())
        }
        fn window(&self, action: &str, _: serde_json::Value) -> Result<serde_json::Value, orbyte_core::AppError> {
            Ok(serde_json::Value::Bool(action == "confirm"))
        }
    }

    fn git(dir: &std::path::Path, args: &[&str]) {
        let ok = std::process::Command::new("git").args(["-c", "user.name=t", "-c", "user.email=t@example.invalid"]).args(args).current_dir(dir).status().unwrap().success();
        assert!(ok, "git {args:?}");
    }

    /// A scripted `claude`: logs its folder, then ends with a final answer (or fails when FAIL is in the prompt).
    const FAKE_CLAUDE: &str = r#"
const fs = require('node:fs');
let stdin = '';
process.stdin.on('data', (d) => (stdin += d));
process.stdin.on('end', () => {
  fs.appendFileSync(process.argv[2], JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(3) }) + '\n');
  const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
  out({ type: 'system', subtype: 'init', session_id: 's1', permissionMode: 'plan' });
  if (stdin.includes('FAIL') || process.argv.join(' ').includes('FAIL')) {
    out({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: 's1', result: 'boom' });
    process.exit(1);
  }
  out({ type: 'result', subtype: 'success', is_error: false, session_id: 's1', result: '{"type":"final","message":"done"}' });
});
"#;

    /// The whole app wiring: each mission step is a recorded agent task (the real task runner and Claude Code client,
    /// with a scripted CLI) run inside the step's git worktree, not the project folder.
    #[tokio::test(flavor = "multi_thread")]
    async fn mission_steps_run_as_agent_tasks_in_their_worktree() {
        use serde_json::{json, Value};
        let Some(node) = orbyte_core::process::which("node") else { return };
        let ud = tempfile::tempdir().unwrap();
        let proj = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(proj.path()).unwrap();
        std::fs::write(root.join("README.md"), "# Demo\n").unwrap();
        git(&root, &["init", "-q"]);
        git(&root, &["add", "."]);
        git(&root, &["commit", "-q", "-m", "init"]);
        let script = ud.path().join("fake-claude.js");
        let log = ud.path().join("calls.ndjson");
        std::fs::write(&script, FAKE_CLAUDE).unwrap();

        let h = orbyte_app_services::open(ud.path());
        let services = Services::new(Arc::new(orbyte_core::RecordingEmitter::default()), h.settings.clone(), h.secrets.clone(), ud.path().into(), ud.path().into());
        services.set_shell(Arc::new(ConfirmShell));
        orbyte_app_services::attach(&services, &h);
        let mut r = Router::new();
        register_all(&mut r);
        init_all(&services);
        let args = vec![script.display().to_string(), log.display().to_string()];
        orbyte_agents::set_cli_resolve(&services, Some(Arc::new(move || Some(orbyte_agents::CliPath { file: node.clone(), prefix_args: args.clone() }))));
        services.set_root("default", Some(root.clone()));

        let target = json!({ "command": "claude", "loginTermsAcknowledged": true }).to_string();
        let v = r.dispatch(&services, "providers:add", true, json!({ "label": "Claude", "kind": "claude-code", "target": target })).await;
        let pid = v["data"]["id"].as_str().unwrap_or_else(|| panic!("{v}")).to_string();

        let plan = json!({ "title": "t", "context": false, "nodes": [
            { "id": "a", "title": "a", "prompt": "write a", "ownedPaths": ["src"] },
            { "id": "b", "title": "b", "prompt": "please FAIL", "ownedPaths": ["lib"], "dependsOn": ["a"] }
        ] });
        let v = r.dispatch(&services, "missions:start", true, json!({ "providerId": pid, "plan": plan })).await;
        let id = v["data"]["missionId"].as_str().unwrap_or_else(|| panic!("{v}")).to_string();
        let mut st = Value::Null;
        for _ in 0..600 {
            st = r.dispatch(&services, "missions:status", true, json!({ "missionId": id })).await["data"].clone();
            if st["running"] == false {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        assert_eq!(st["running"], false, "{st}");
        assert_eq!(st["nodes"]["a"]["state"], "done", "{st}");
        assert_eq!(st["nodes"]["b"]["state"], "failed", "{st}");

        // Each step ran the CLI in its own worktree, outside the project folder.
        let calls: Vec<Value> = std::fs::read_to_string(&log).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect();
        assert!(!calls.is_empty());
        for c in &calls {
            let cwd = std::path::PathBuf::from(c["cwd"].as_str().unwrap());
            assert!(!cwd.starts_with(&root), "ran in the project folder: {cwd:?}");
            assert!(cwd.to_string_lossy().contains(&id), "{cwd:?}");
        }
        // And each step is a recorded task with its outcome.
        let tasks = orbyte_agents::handlers::recorder(&services).list_tasks(50).unwrap();
        let mut statuses: Vec<String> = tasks.iter().map(|t| t.status.clone()).collect();
        statuses.sort();
        assert_eq!(statuses, vec!["completed".to_string(), "failed".to_string()]);
        orbyte_agents::cancel_all(&services).await;
        services.set_root("default", None);
        h.close();
    }

    /// Every channel of the renderer contract has a Rust handler.
    #[test]
    fn every_contract_channel_is_registered() {
        let missing = unregistered();
        assert!(missing.is_empty(), "{} unregistered channels: {missing:?}", missing.len());
    }
}
