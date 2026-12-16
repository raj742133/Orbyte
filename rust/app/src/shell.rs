//! Native services for the backend (`orbyte_core::Shell`): folder picker, external links (http/https only),
//! reveal in Explorer, confirmation dialogs and window actions. Dialog calls block, so callers run them off the
//! UI thread (every backend handler does: they run on the tokio runtime).
use orbyte_core::{AppError, Shell};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager, Theme, UserAttentionType};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;

/// Translucency is on: the window and page backgrounds stay clear so the acrylic material shows.
static TRANSLUCENT: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// The window's background: clear while translucent, else the theme's opaque colour (shown before the page paints).
fn paint(w: &tauri::WebviewWindow) {
    let color = if TRANSLUCENT.load(std::sync::atomic::Ordering::Relaxed) {
        tauri::window::Color(0, 0, 0, 0)
    } else {
        let dark = w.theme().map(|t| t == Theme::Dark).unwrap_or(true);
        let (r, g, b) = crate::window::rgb(crate::window::window_colors(dark).0);
        tauri::window::Color(r, g, b, 255)
    };
    let _ = w.set_background_color(Some(color));
}

pub struct TauriShell {
    pub app: AppHandle,
}

/// Only http(s) URLs with a host leave the app.
pub fn external_url_ok(url: &str) -> bool {
    url::Url::parse(url).map(|u| matches!(u.scheme(), "http" | "https") && u.host_str().is_some_and(|h| !h.is_empty())).unwrap_or(false)
}

/// `{message, detail, ok | buttons[0], kind | type}` → (title text, body, ok label, kind).
pub fn confirm_parts(arg: &Value) -> (String, String, String, &'static str) {
    let s = |k: &str| arg.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    let ok = arg.get("ok").and_then(Value::as_str).or_else(|| arg.get("buttons").and_then(|b| b.get(0)).and_then(Value::as_str)).unwrap_or("OK");
    let kind = match arg.get("kind").or_else(|| arg.get("type")).and_then(Value::as_str) {
        Some("warning") => "warning",
        Some("error") => "error",
        _ => "info",
    };
    let cut = |t: String, n: usize| t.chars().take(n).collect::<String>();
    (cut(s("message"), 300), cut(s("detail"), 2000), cut(ok.to_string(), 40), kind)
}

impl TauriShell {
    fn main(&self) -> Option<tauri::WebviewWindow> {
        self.app.get_webview_window("main")
    }

    fn confirm(&self, arg: &Value) -> bool {
        let (message, detail, ok, kind) = confirm_parts(arg);
        let body = if detail.is_empty() { message.clone() } else { format!("{message}\n\n{detail}") };
        let mut d = self
            .app
            .dialog()
            .message(body)
            .title("Orbyte")
            .buttons(MessageDialogButtons::OkCancelCustom(ok, "Cancel".into()))
            .kind(match kind {
                "warning" => MessageDialogKind::Warning,
                "error" => MessageDialogKind::Error,
                _ => MessageDialogKind::Info,
            });
        if let Some(w) = self.main() {
            d = d.parent(&w);
        }
        d.blocking_show()
    }
}

#[async_trait::async_trait]
impl Shell for TauriShell {
    async fn pick_folder(&self) -> Option<PathBuf> {
        if let Some(ws) = e2e_workspace() {
            return Some(ws);
        }
        let (tx, rx) = tokio::sync::oneshot::channel();
        let mut b = self.app.dialog().file();
        if let Some(w) = self.main() {
            b = b.set_parent(&w);
        }
        b.pick_folder(move |p| {
            let _ = tx.send(p.and_then(|p| p.into_path().ok()));
        });
        rx.await.ok().flatten()
    }

    fn open_external(&self, url: &str) -> Result<(), AppError> {
        if !external_url_ok(url) {
            return Err(AppError::validation("Only http and https links can be opened."));
        }
        self.app.opener().open_url(url, None::<&str>).map_err(AppError::internal)
    }

    fn reveal(&self, path: &Path) -> Result<(), AppError> {
        if !path.is_absolute() {
            return Err(AppError::path_rejected("Not an absolute path."));
        }
        self.app.opener().reveal_item_in_dir(path).map_err(AppError::internal)
    }

    fn window(&self, action: &str, arg: Value) -> Result<Value, AppError> {
        let main = self.main();
        // E2E (debug builds only): the harness answers like a stubbed Electron dialog.showMessageBox.
        if action == "confirm" {
            if let Some(n) = crate::e2e::dialog_answer(&arg) {
                return Ok(Value::Bool(n == 0));
            }
        }
        match action {
            // E2E (debug builds only, like unpackaged Electron): answer yes, or no with ORBYTE_E2E_CONFIRM=no.
            "confirm" if e2e_workspace().is_some() => Ok(Value::Bool(std::env::var("ORBYTE_E2E_CONFIRM").as_deref() != Ok("no"))),
            "confirm" => Ok(Value::Bool(self.confirm(&arg))),
            "trash" => {
                let p = PathBuf::from(arg.get("path").and_then(Value::as_str).unwrap_or(""));
                if !p.is_absolute() || !p.exists() {
                    return Err(AppError::path_rejected("Not an existing absolute path."));
                }
                Ok(Value::Bool(trash(&p)))
            }
            "theme" => {
                let t = match arg.as_str() {
                    Some("dark") => Some(Theme::Dark),
                    Some("light") => Some(Theme::Light),
                    _ => None,
                };
                if let Some(w) = main {
                    let _ = w.set_theme(t);
                    paint(&w);
                }
                Ok(Value::Null)
            }
            // Windows 11 acrylic behind the page, as Electron's setBackgroundMaterial('acrylic'). The window is
            // created transparent (main.rs); here the material is set and the page background cleared, or both undone.
            "translucent" => {
                let on = arg.get("on").and_then(Value::as_bool).unwrap_or(false);
                let Some(w) = main else { return Ok(Value::Bool(false)) };
                if !cfg!(windows) {
                    return Ok(Value::Bool(false));
                }
                let effects = on.then(|| tauri::utils::config::WindowEffectsConfig {
                    effects: vec![tauri::window::Effect::Acrylic],
                    ..Default::default()
                });
                if let Err(e) = w.set_effects(effects) {
                    eprintln!("could not change the window material: {e}");
                    return Ok(Value::Bool(false));
                }
                TRANSLUCENT.store(on, std::sync::atomic::Ordering::Relaxed);
                paint(&w);
                Ok(Value::Bool(true))
            }
            "attention" => {
                // Only while the window is in the background (as Electron): flash the taskbar button and show a
                // notification with a fixed text (notify::allowed refuses anything else).
                let background = main.as_ref().is_some_and(|w| !w.is_focused().unwrap_or(true));
                if background {
                    if arg.get("flash").and_then(Value::as_bool) == Some(true) {
                        if let Some(w) = main {
                            let _ = w.request_user_attention(Some(UserAttentionType::Informational));
                        }
                    }
                    if let Some(body) = arg.get("notify").and_then(Value::as_str) {
                        crate::notify::show(body);
                    }
                }
                Ok(Value::Null)
            }
            // The main window is frameless: the renderer draws minimize / maximize / close (`app:window`).
            "controls" => Ok(Value::Bool(cfg!(windows))),
            "minimize" => Ok(main.map(|w| w.minimize().is_ok()).map(Value::Bool).unwrap_or(Value::Null)),
            "toggleMaximize" => Ok(main.map(|w| if w.is_maximized().unwrap_or(false) { w.unmaximize().is_ok() } else { w.maximize().is_ok() }).map(Value::Bool).unwrap_or(Value::Null)),
            "close" => Ok(main.map(|w| w.close().is_ok()).map(Value::Bool).unwrap_or(Value::Null)),
            "quit" => {
                self.app.exit(0);
                Ok(Value::Null)
            }
            "info" => Ok(main.map(|w| json!({ "focused": w.is_focused().unwrap_or(false), "maximized": w.is_maximized().unwrap_or(false) })).unwrap_or(Value::Null)),
            _ => Err(AppError::validation("Unknown window action.")),
        }
    }
}

/// Recycle Bin on Windows. The path goes through an environment variable, never into the command text.
fn trash(p: &Path) -> bool {
    #[cfg(windows)]
    {
        let script = "Add-Type -AssemblyName Microsoft.VisualBasic; $p = $env:ORBYTE_TRASH_PATH; \
            if (Test-Path -LiteralPath $p -PathType Container) { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p, 'OnlyErrorDialogs', 'SendToRecycleBin') } \
            else { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, 'OnlyErrorDialogs', 'SendToRecycleBin') }";
        std::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", script])
            .env("ORBYTE_TRASH_PATH", p)
            .stdin(std::process::Stdio::null())
            .output()
            .map(|o| o.status.success() && !p.exists())
            .unwrap_or(false)
    }
    #[cfg(not(windows))]
    {
        let _ = p;
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_web_links_leave_the_app() {
        assert!(external_url_ok("https://example.com/x"));
        assert!(external_url_ok("http://localhost:3000"));
        for bad in ["file:///C:/Windows/notepad.exe", "javascript:alert(1)", "ms-settings:", "mailto:a@b.c", "https://", "not a url", "C:\\x"] {
            assert!(!external_url_ok(bad), "{bad}");
        }
    }

    #[test]
    fn confirm_reads_both_argument_shapes() {
        let (m, d, ok, k) = confirm_parts(&json!({ "message": "Clear?", "detail": "All of it", "ok": "Clear", "kind": "warning" }));
        assert_eq!((m.as_str(), d.as_str(), ok.as_str(), k), ("Clear?", "All of it", "Clear", "warning"));
        let (_, _, ok, k) = confirm_parts(&json!({ "type": "question", "message": "x", "buttons": ["Delete", "Cancel"] }));
        assert_eq!((ok.as_str(), k), ("Delete", "info"));
        assert_eq!(confirm_parts(&Value::Null).2, "OK");
    }
}

/// Dev/E2E only: the folder the picker returns instead of showing a dialog. Ignored in release builds.
pub fn e2e_workspace() -> Option<PathBuf> {
    if !cfg!(debug_assertions) {
        return None;
    }
    std::env::var_os("ORBYTE_E2E_WORKSPACE").map(|p| std::path::absolute(PathBuf::from(p)).unwrap_or_default())
}
