//! WebView2 calls behind a Tauri child webview: Chrome DevTools Protocol methods and events, and a request filter.
use orbyte_core::{AppError, AppResult, ErrorCode};
use orbyte_web::views::{EventSink, UrlFilter, ViewEvent, ViewId};
use parking_lot::Mutex;
use serde_json::Value;
use std::sync::Arc;
use tauri::Webview;
use webview2_com::Microsoft::Web::WebView2::Win32::*;
use webview2_com::{take_pwstr, CallDevToolsProtocolMethodCompletedHandler, DevToolsProtocolEventReceivedEventHandler, WebResourceRequestedEventHandler};
use windows::core::{Interface, HSTRING, PWSTR};

/// One CDP method call; 20 s at most.
pub async fn call(wv: &Webview, method: &str, params: &Value) -> AppResult<Value> {
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<String, String>>();
    let tx = Arc::new(Mutex::new(Some(tx)));
    let (m, p) = (HSTRING::from(method), HSTRING::from(params.to_string()));
    let t2 = tx.clone();
    wv.with_webview(move |pw| {
        let fail = |e: String| {
            if let Some(tx) = t2.lock().take() {
                let _ = tx.send(Err(e));
            }
        };
        let core = match unsafe { pw.controller().CoreWebView2() } {
            Ok(c) => c,
            Err(e) => return fail(e.message()),
        };
        let t3 = t2.clone();
        let handler = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |hr, json| {
            if let Some(tx) = t3.lock().take() {
                let _ = tx.send(match hr {
                    Ok(()) => Ok(json),
                    Err(e) => Err(if json.is_empty() { e.message() } else { json }),
                });
            }
            Ok(())
        }));
        if let Err(e) = unsafe { core.CallDevToolsProtocolMethod(&m, &p, &handler) } {
            fail(e.message());
        }
    })
    .map_err(AppError::internal)?;
    match tokio::time::timeout(std::time::Duration::from_secs(20), rx).await {
        Ok(Ok(Ok(json))) => serde_json::from_str(&json).map_err(AppError::internal),
        Ok(Ok(Err(e))) => Err(AppError::new(ErrorCode::ProviderFailed, format!("{method} failed: {}", e.chars().take(300).collect::<String>()))),
        _ => Err(AppError::new(ErrorCode::ProviderFailed, format!("{method} timed out."))),
    }
}

/// Installs the request filter and CDP event forwarding on a new view (asynchronously, on the UI thread).
pub fn attach(wv: &Webview, id: ViewId, filter: Option<UrlFilter>, events: Vec<String>, sink: EventSink) {
    if filter.is_none() && events.is_empty() {
        return;
    }
    let _ = wv.with_webview(move |pw| unsafe {
        let Ok(core) = pw.controller().CoreWebView2() else { return };
        if let Some(filter) = filter {
            let env = core.cast::<ICoreWebView2_2>().and_then(|c| c.Environment());
            if let Ok(env) = env {
                let s = sink.clone();
                let handler = WebResourceRequestedEventHandler::create(Box::new(move |_wv, args| {
                    let Some(args) = args else { return Ok(()) };
                    let mut uri = PWSTR::null();
                    args.Request()?.Uri(&mut uri)?;
                    let uri = take_pwstr(uri);
                    if !filter(&uri) {
                        let resp = env.CreateWebResourceResponse(None, 403, &HSTRING::from("Blocked"), &HSTRING::from(""))?;
                        args.SetResponse(&resp)?;
                        s(id, ViewEvent::Blocked { url: uri });
                    }
                    Ok(())
                }));
                let mut token = 0i64;
                if core.AddWebResourceRequestedFilter(&HSTRING::from("*"), COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL).is_ok() {
                    let _ = core.add_WebResourceRequested(&handler, &mut token);
                }
            }
        }
        let mut domains: Vec<String> = events.iter().filter_map(|e| e.split_once('.').map(|d| d.0.to_string())).collect();
        domains.sort();
        domains.dedup();
        for d in domains {
            let noop = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(|_, _| Ok(())));
            let _ = core.CallDevToolsProtocolMethod(&HSTRING::from(format!("{d}.enable")), &HSTRING::from("{}"), &noop);
        }
        for name in events {
            let Ok(rx) = core.GetDevToolsProtocolEventReceiver(&HSTRING::from(name.as_str())) else { continue };
            let s = sink.clone();
            let handler = DevToolsProtocolEventReceivedEventHandler::create(Box::new(move |_wv, args| {
                let Some(args) = args else { return Ok(()) };
                let mut json = PWSTR::null();
                args.ParameterObjectAsJson(&mut json)?;
                let params = serde_json::from_str(&take_pwstr(json)).unwrap_or(Value::Null);
                s(id, ViewEvent::Cdp { method: name.clone(), params });
                Ok(())
            }));
            let mut token = 0i64;
            let _ = rx.add_DevToolsProtocolEventReceived(&handler, &mut token);
        }
    });
}

/// Runs `f` when the page calls `window.close()` (WebView2's WindowCloseRequested; used by sign-in popups).
pub fn on_close_requested(wv: &Webview, f: impl Fn() + Send + Sync + 'static) {
    let f = Arc::new(f);
    let _ = wv.with_webview(move |pw| unsafe {
        let Ok(core) = pw.controller().CoreWebView2() else { return };
        let f = f.clone();
        let handler = webview2_com::WindowCloseRequestedEventHandler::create(Box::new(move |_wv, _args| {
            f();
            Ok(())
        }));
        let mut token = 0i64;
        let _ = core.add_WindowCloseRequested(&handler, &mut token);
    });
}

/// Lets CSS `app-region: drag` move the window (WebView2 non-client regions): the frameless main window's top bar
/// drags, double-click maximizes and Windows snap works, as with Electron's hidden title bar.
pub fn enable_drag_regions(wv: &Webview) {
    let _ = wv.with_webview(|pw| unsafe {
        let Ok(core) = pw.controller().CoreWebView2() else { return };
        if let Ok(settings) = core.Settings() {
            if let Ok(s9) = settings.cast::<ICoreWebView2Settings9>() {
                let _ = s9.SetIsNonClientRegionSupportEnabled(true);
            }
        }
    });
}
