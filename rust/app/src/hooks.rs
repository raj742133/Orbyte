//! Cross-crate glue the agent engine needs from the rest of the app (orbyte_agents::AgentHooks).
use orbyte_agents::AgentHooks;
use orbyte_core::Services;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::{Arc, Weak};

/// Native yes/no dialog through the app's Shell. Anything but an explicit yes is a no.
async fn confirm(s: Weak<Services>, message: String, detail: String, yes: &'static str) -> bool {
    let Some(s) = s.upgrade() else { return false };
    tokio::task::spawn_blocking(move || {
        let arg = json!({ "type": "question", "message": message, "detail": detail, "buttons": [yes, "Cancel"], "defaultId": 1, "cancelId": 1 });
        matches!(s.shell().window("confirm", arg), Ok(Value::Bool(true)))
    })
    .await
    .unwrap_or(false)
}

pub fn install(services: &Arc<Services>) {
    let w = Arc::downgrade(services);
    let (w1, w2, w3) = (w.clone(), w.clone(), w);
    let hooks = AgentHooks {
        confirm_workspace: Some(Arc::new(move |root: PathBuf| {
            let w = w1.clone();
            Box::pin(async move {
                let detail = format!("{}\n\nThe agent can read files here and, in Act mode, propose edits for your approval.", root.display());
                confirm(w, "Run an agent in this folder?".into(), detail, "Run agent").await
            })
        })),
        confirm_agy_tools: Some(Arc::new(move || {
            let w = w2.clone();
            Box::pin(async move {
                confirm(w, "Add Orbyte's test tools to Antigravity?".into(), "Antigravity will be able to call Orbyte's preview and testing tools for this project.".into(), "Add tools").await
            })
        })),
        mcp_config: Some(Arc::new(move |project: String| {
            let w = w3.clone();
            Box::pin(async move {
                let s = w.upgrade()?;
                orbyte_web::preview_mcp_config(&s, &project).await.ok()
            })
        })),
        ..Default::default()
    };
    orbyte_agents::set_hooks(services, hooks);
}
