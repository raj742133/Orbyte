//! Orbyte web: the Browser tab, Live Preview, the live headless-Chrome view, headless page reading, the preview MCP
//! server for agents, and the Claude Code IDE bridge (ports of `browser*.ts`, `preview*.ts`, `live-chrome.ts`,
//! `external-browser.ts` and `ide-bridge/*`).
//!
//! Embedded pages (Electron's `WebContentsView`) are reached through [`views::EmbeddedViews`], which the app crate
//! implements with Tauri child webviews; every policy and state decision stays here.
pub mod browser;
pub mod browser_policy;
pub mod cdp;
pub mod diff;
pub mod external_browser;
pub mod ide;
pub mod live_chrome;
pub mod preview;
pub mod preview_core;
pub mod preview_mcp;
pub mod sys;
pub mod views;

#[cfg(test)]
pub(crate) mod test_util;

use orbyte_core::{Ctx, Perm, Router, Services};
use serde::Deserialize;
use std::sync::Arc;

pub use views::{set_views, EmbeddedViews};

/// A runtime handle for work started from UI-thread callbacks (set by `init`).
pub(crate) static RUNTIME: once_cell::sync::OnceCell<tokio::runtime::Handle> = once_cell::sync::OnceCell::new();

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReadReq {
    url: String,
}

/// Every channel this crate owns.
pub fn register(r: &mut Router) {
    browser::register(r);
    preview::register(r);
    live_chrome::register(r);
    ide::register(r);
    r.add("browser:read", Perm::Write, |ctx: Ctx, req: ReadReq| async move {
        browser_policy::web_url_input_ok(&req.url)?;
        external_browser::ExternalBrowser::get(&ctx.services).read(&req.url).await
    });
}

/// Background work: the IDE bridge follows the `ideBridge` setting. Call from inside the tokio runtime.
pub fn init(services: &Arc<Services>) {
    if let Ok(h) = tokio::runtime::Handle::try_current() {
        let _ = RUNTIME.set(h);
    }
    ide::init(services);
}

/// Stops everything this crate started (previews' dev servers, headless Chrome, the IDE bridge and its lock file).
pub async fn shutdown(services: &Arc<Services>) {
    for p in preview::Preview::all(services) {
        p.teardown().await;
    }
    live_chrome::LiveChrome::get(services).dispose();
    browser::WebBrowser::get(services).dispose();
    ide::bridge(services).stop().await;
}

/// The `--mcp-config` JSON of a project's preview MCP server (for the agent crate's Claude Code runs).
pub async fn preview_mcp_config(services: &Arc<Services>, project_id: &str) -> orbyte_core::AppResult<String> {
    preview_mcp::PreviewMcp::for_project(services, project_id).config().await
}

/// Environment for Orbyte terminals so `claude` started there connects to the IDE bridge (empty when it is off).
pub fn ide_terminal_env(services: &Arc<Services>) -> Vec<(String, String)> {
    if ide::status(services).port.is_none() {
        return vec![];
    }
    ide::bridge(services).terminal_env()
}
