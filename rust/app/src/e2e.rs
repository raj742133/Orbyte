//! Debug-build end-to-end test hooks, on only with `ORBYTE_E2E_HOOKS=1` (never in release builds). They give the
//! Playwright harness (tests/e2e-tauri/patch.cjs) what the Electron specs read from the main process: windows and
//! child webviews, script in a child page, window size, and answers to native dialogs.
use serde_json::{json, Value};
use std::io::{Read, Write};
use tauri::{AppHandle, LogicalSize, Manager, Webview};

pub fn enabled() -> bool {
    cfg!(debug_assertions) && std::env::var("ORBYTE_E2E_HOOKS").as_deref() == Ok("1")
}

/// The UI tests' DevTools port for the main window only (debug builds). WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS would
/// replace the arguments of every WebView2 environment, including the Live Preview's own DevTools port, so it is
/// cleared here before any webview starts. Call first thing in `main`.
pub fn take_cdp_port() -> Option<u16> {
    if !enabled() {
        return None;
    }
    let port = std::env::var("ORBYTE_E2E_CDP_PORT").ok()?.parse::<u16>().ok()?;
    std::env::remove_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS");
    Some(port)
}

fn logical(w: &tauri::Window) -> (f64, f64) {
    let scale = w.scale_factor().unwrap_or(1.0);
    w.inner_size().map(|s| s.to_logical::<f64>(scale)).map(|s| (s.width, s.height)).unwrap_or((0.0, 0.0))
}

#[tauri::command]
pub async fn e2e(app: AppHandle, webview: Webview, action: String, arg: Option<Value>) -> Result<Value, String> {
    if !enabled() || webview.label() != "main" {
        return Err("unavailable".into());
    }
    let arg = arg.unwrap_or(Value::Null);
    let s = |k: &str| arg.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    match action.as_str() {
        "windows" => Ok(Value::Array(
            app.windows()
                .values()
                .map(|w| {
                    let (width, height) = logical(w);
                    let url = w.webviews().first().and_then(|v| v.url().ok()).map(|u| u.to_string()).unwrap_or_default();
                    json!({ "label": w.label(), "title": w.title().unwrap_or_default(), "width": width, "height": height, "url": url, "child": w.label() != "main", "focused": w.is_focused().unwrap_or(false) })
                })
                .collect(),
        )),
        "views" => {
            let mut out = vec![];
            for (label, v) in app.webviews() {
                if label == "main" {
                    continue;
                }
                let scale = v.window().scale_factor().unwrap_or(1.0);
                let pos = v.position().map(|p| p.to_logical::<f64>(scale)).map(|p| (p.x, p.y)).unwrap_or((0.0, 0.0));
                let size = v.size().map(|p| p.to_logical::<f64>(scale)).map(|p| (p.width, p.height)).unwrap_or((0.0, 0.0));
                let visible = eval(&v, "document.visibilityState === 'visible'").await.ok().and_then(|x| x.as_bool()).unwrap_or(false);
                out.push(json!({ "label": label, "window": v.window().label(), "url": v.url().map(|u| u.to_string()).unwrap_or_default(), "x": pos.0, "y": pos.1, "width": size.0, "height": size.1, "visible": visible }));
            }
            Ok(Value::Array(out))
        }
        "eval" => {
            let v = app.get_webview(&s("label")).ok_or("no such view")?;
            eval(&v, &s("code")).await
        }
        // A real mouse event at page coordinates (CDP Input; Electron's sendInputEvent).
        "mouse" => {
            let v = app.get_webview(&s("label")).ok_or("no such view")?;
            let (x, y) = (arg.get("x").and_then(Value::as_f64).unwrap_or(0.0), arg.get("y").and_then(Value::as_f64).unwrap_or(0.0));
            let t = match s("type").as_str() {
                "mouseDown" => "mousePressed",
                "mouseUp" => "mouseReleased",
                _ => "mouseMoved",
            };
            crate::webview2::call(&v, "Input.dispatchMouseEvent", &json!({ "type": t, "x": x, "y": y, "button": "left", "clickCount": 1 })).await.map_err(|e| e.message)?;
            Ok(Value::Null)
        }
        // A key press in a child page (CDP Input, like Electron's sendInputEvent keyDown/keyUp): {label, key, vk, modifiers}.
        // modifiers: CDP bits (1 Alt, 2 Ctrl, 4 Meta, 8 Shift).
        "key" => {
            let v = app.get_webview(&s("label")).ok_or("no such view")?;
            let vk = arg.get("vk").and_then(Value::as_u64).unwrap_or(0);
            let m = arg.get("modifiers").and_then(Value::as_u64).unwrap_or(0);
            let _ = v.set_focus();
            for t in ["rawKeyDown", "keyUp"] {
                let p = json!({ "type": t, "key": s("key"), "windowsVirtualKeyCode": vk, "nativeVirtualKeyCode": vk, "modifiers": m });
                crate::webview2::call(&v, "Input.dispatchKeyEvent", &p).await.map_err(|e| e.message)?;
            }
            Ok(Value::Null)
        }
        // Real keyboard input (Windows SendInput) into a child page, for keys the page must not see first:
        // {label, vk, ctrl, shift, alt}. Sent only while this app's window is in front.
        #[cfg(windows)]
        "osKey" => {
            let v = app.get_webview(&s("label")).ok_or("no such view")?;
            let _ = v.window().set_focus();
            let _ = v.set_focus();
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
            let b = |k: &str| arg.get(k).and_then(Value::as_bool).unwrap_or(false);
            let vk = arg.get("vk").and_then(Value::as_u64).unwrap_or(0) as u16;
            os_key(vk, b("ctrl"), b("shift"), b("alt"))?;
            Ok(Value::Null)
        }
        "focus" => {
            let label = if s("label").is_empty() { "main".to_string() } else { s("label") };
            app.get_window(&label).ok_or("no such window")?.set_focus().map_err(|e| e.to_string())?;
            Ok(Value::Null)
        }
        "setSize" => {
            let label = if s("label").is_empty() { "main".to_string() } else { s("label") };
            let w = app.get_window(&label).ok_or("no such window")?;
            let (width, height) = (arg.get("width").and_then(Value::as_f64).unwrap_or(800.0), arg.get("height").and_then(Value::as_f64).unwrap_or(600.0));
            w.set_size(LogicalSize::new(width, height)).map_err(|e| e.to_string())?;
            Ok(Value::Null)
        }
        "zoom" => {
            let label = if s("label").is_empty() { "main".to_string() } else { s("label") };
            let v = app.get_webview(&label).ok_or("no such view")?;
            v.set_zoom(arg.get("factor").and_then(Value::as_f64).unwrap_or(1.0)).map_err(|e| e.to_string())?;
            Ok(Value::Null)
        }
        "closeWindow" => {
            let w = app.get_window(&s("label")).ok_or("no such window")?;
            w.destroy().map_err(|e| e.to_string())?;
            Ok(Value::Null)
        }
        _ => Err("unknown action".into()),
    }
}

/// Runs script in a child page (CDP Runtime.evaluate, promises awaited, as a user gesture) and returns its value.
async fn eval(v: &Webview, code: &str) -> Result<Value, String> {
    #[cfg(windows)]
    {
        // A page destroyed mid-call (a sign-in pop-up closing itself) never answers: give up instead of hanging the hook.
        let params = json!({ "expression": code, "awaitPromise": true, "returnByValue": true, "userGesture": true });
        let call = crate::webview2::call(v, "Runtime.evaluate", &params);
        let r = tokio::time::timeout(std::time::Duration::from_secs(5), call)
            .await
            .map_err(|_| "page did not answer".to_string())?
            .map_err(|e| e.message)?;
        if let Some(ex) = r.get("exceptionDetails") {
            return Err(ex.get("text").and_then(Value::as_str).unwrap_or("script failed").to_string());
        }
        Ok(r.pointer("/result/value").cloned().unwrap_or(Value::Null))
    }
    #[cfg(not(windows))]
    {
        let _ = (v, code);
        Err("unsupported".into())
    }
}

/// A native dialog in E2E runs: asks the harness (`ORBYTE_E2E_DIALOG_URL`, a loopback HTTP endpoint) for the button
/// index, like an Electron spec replacing `dialog.showMessageBox`. Without a harness answer: the first button.
pub fn dialog_answer(arg: &Value) -> Option<i64> {
    if !enabled() {
        return None;
    }
    let url = std::env::var("ORBYTE_E2E_DIALOG_URL").ok()?;
    let addr = url.strip_prefix("http://")?.trim_end_matches('/').to_string();
    if !addr.starts_with("127.0.0.1:") {
        return None;
    }
    let body = arg.to_string();
    let mut s = std::net::TcpStream::connect(&addr).ok()?;
    let _ = s.set_read_timeout(Some(std::time::Duration::from_secs(30)));
    write!(s, "POST /dialog HTTP/1.0\r\nHost: {addr}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}", body.len()).ok()?;
    let mut out = String::new();
    s.read_to_string(&mut out).ok()?;
    let json = out.split("\r\n\r\n").nth(1)?;
    serde_json::from_str::<Value>(json).ok()?.get("response").and_then(Value::as_i64)
}

#[cfg(windows)]
fn os_key(vk: u16, ctrl: bool, shift: bool, alt: bool) -> Result<(), String> {
    use windows::Win32::UI::Input::KeyboardAndMouse::*;
    use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId};
    let mut pid = 0u32;
    unsafe { GetWindowThreadProcessId(GetForegroundWindow(), Some(&mut pid)) };
    if pid != std::process::id() {
        return Err("Orbyte is not the foreground window; no key sent".into());
    }
    let ev = |k: VIRTUAL_KEY, up: bool| INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: k, wScan: 0, dwFlags: if up { KEYEVENTF_KEYUP } else { KEYBD_EVENT_FLAGS(0) }, time: 0, dwExtraInfo: 0 } },
    };
    let mods: Vec<VIRTUAL_KEY> = [(ctrl, VK_CONTROL), (shift, VK_SHIFT), (alt, VK_MENU)].into_iter().filter(|m| m.0).map(|m| m.1).collect();
    let mut seq: Vec<INPUT> = mods.iter().map(|m| ev(*m, false)).collect();
    seq.push(ev(VIRTUAL_KEY(vk), false));
    seq.push(ev(VIRTUAL_KEY(vk), true));
    seq.extend(mods.iter().rev().map(|m| ev(*m, true)));
    let sent = unsafe { SendInput(&seq, std::mem::size_of::<INPUT>() as i32) };
    if sent as usize != seq.len() {
        return Err("SendInput refused the keys".into());
    }
    Ok(())
}
