//! `missions:draftPlan`: an agent splits a goal into phases (UI, frontend, backend, tests, ...) and returns a mission
//! plan. The reply is untrusted: it is parsed as JSON, any agent or routing it names is dropped (the user picks the
//! agent, model and effort for each step), and the plan is validated like a hand-written one. Nothing runs.
use super::dag::{check_parsed, PlanCheck};
use super::plan::parse_plan;
use crate::validation;
use orbyte_core::{AppError, AppResult, CancellationToken, ErrorCode, ModelRequest};
use serde_json::{json, Map, Value};
use std::path::Path;
use std::time::Duration;

pub const DRAFT_TIMEOUT: Duration = Duration::from_secs(240);
/// Steps a drafted plan may have (the plan format allows 20; a draft stays reviewable).
pub const DRAFT_MAX_STEPS: usize = 8;
const FILES_MAX: usize = 150;
const SKIP: [&str; 12] = [".git", "node_modules", "target", "dist", "build", "out", ".next", "coverage", ".orbyte", ".turbo", ".cache", ".venv"];

/// Top of the project tree (two levels), so the agent can name real files and folders in ownedPaths.
pub fn project_outline(root: &Path) -> Vec<String> {
    let mut out = vec![];
    let list = |dir: &Path| -> Vec<(String, bool)> {
        let mut v: Vec<(String, bool)> = std::fs::read_dir(dir)
            .map(|rd| rd.filter_map(Result::ok).map(|e| (e.file_name().to_string_lossy().into_owned(), e.file_type().map(|t| t.is_dir()).unwrap_or(false))).collect())
            .unwrap_or_default();
        v.sort();
        v
    };
    for (name, is_dir) in list(root) {
        if SKIP.contains(&name.as_str()) || name.starts_with(".env") {
            continue;
        }
        if out.len() >= FILES_MAX {
            break;
        }
        if is_dir {
            out.push(format!("{name}/"));
            for (child, child_dir) in list(&root.join(&name)) {
                if out.len() >= FILES_MAX || SKIP.contains(&child.as_str()) || child.starts_with(".env") {
                    continue;
                }
                out.push(format!("{name}/{child}{}", if child_dir { "/" } else { "" }));
            }
        } else {
            out.push(name);
        }
    }
    out
}

pub fn build_prompt(goal: &str, outline: &[String]) -> String {
    format!(
        "You are planning work for a coding mission. Split the goal below into at most {DRAFT_MAX_STEPS} steps, grouped by phase \
(for example: Plan, UI, Frontend, Backend, Data, Tests, Docs). Each step is done by one coding agent in its own copy of the \
project, so give each step the files or folders it may change (ownedPaths). Two steps that can run at the same time must \
not share ownedPaths; if they would, make one depend on the other. Do not write any code and do not run anything.\n\n\
Reply with ONLY one JSON object, no prose, in exactly this shape:\n\
{{\"title\": \"short mission title\", \"nodes\": [{{\"id\": \"lower-case-id\", \"title\": \"Phase: what this step does\", \
\"prompt\": \"instructions for the agent doing this step\", \"dependsOn\": [\"ids of steps that must finish first\"], \
\"ownedPaths\": [\"relative/file.ts\", \"relative/folder\"]}}]}}\n\
ids use a-z, 0-9 and '-'. Titles start with the phase and a colon. Paths are relative to the project root.\n\n\
Goal:\n{goal}\n\nProject files (top two levels):\n{}\n",
        if outline.is_empty() { "(empty folder)".to_string() } else { outline.join("\n") }
    )
}

/// The first balanced `{...}` in the reply (fences and prose around it are ignored).
fn first_object(s: &str) -> Option<&str> {
    let start = s.find('{')?;
    let (mut depth, mut in_str, mut esc) = (0i32, false, false);
    for (i, c) in s[start..].char_indices() {
        if in_str {
            match (esc, c) {
                (true, _) => esc = false,
                (false, '\\') => esc = true,
                (false, '"') => in_str = false,
                _ => {}
            }
            continue;
        }
        match c {
            '"' => in_str = true,
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(&s[start..start + i + 1]);
                }
            }
            _ => {}
        }
    }
    None
}

/// Turns the agent's reply into a valid plan: keeps only the known fields, drops any agent/routing choice, and checks
/// it like a hand-written plan. Errors are short and say what was wrong.
pub fn plan_from_reply(reply: &str) -> Result<Value, String> {
    let raw = first_object(reply).ok_or("The agent did not reply with a plan.")?;
    let v: Value = serde_json::from_str(raw).map_err(|_| "The agent's plan was not valid JSON.".to_string())?;
    let title = v.get("title").and_then(Value::as_str).map(|t| t.trim().chars().take(120).collect::<String>()).filter(|t| !t.is_empty()).unwrap_or_else(|| "Drafted mission".into());
    let nodes = v.get("nodes").and_then(Value::as_array).ok_or("The agent's plan had no steps.")?;
    if nodes.is_empty() {
        return Err("The agent's plan had no steps.".into());
    }
    let keep = ["id", "title", "prompt", "dependsOn", "ownedPaths"];
    let clean: Vec<Value> = nodes
        .iter()
        .take(DRAFT_MAX_STEPS)
        .filter_map(Value::as_object)
        .map(|n| Value::Object(n.iter().filter(|(k, _)| keep.contains(&k.as_str())).map(|(k, v)| (k.clone(), v.clone())).collect::<Map<_, _>>()))
        .collect();
    // A dependency on a step that was cut off (past the limit) would fail the check: drop it.
    let ids: Vec<String> = clean.iter().filter_map(|n| n.get("id").and_then(Value::as_str).map(String::from)).collect();
    let clean: Vec<Value> = clean
        .into_iter()
        .map(|mut n| {
            if let Some(d) = n.get_mut("dependsOn").and_then(Value::as_array_mut) {
                d.retain(|x| x.as_str().is_some_and(|x| ids.iter().any(|i| i == x)));
            }
            n
        })
        .collect();
    let plan = json!({ "title": title, "nodes": clean });
    let parsed = parse_plan(&plan).map_err(|e| format!("The agent's plan did not fit the plan format: {}", e.join("; ")))?;
    match check_parsed(parsed) {
        PlanCheck::Ok { .. } => Ok(plan),
        PlanCheck::Err(e) => Err(format!("The agent's plan did not pass the check: {}", e.join(" "))),
    }
}

/// Asks the provider for a plan. Times out after DRAFT_TIMEOUT.
pub async fn draft(services: &orbyte_core::Services, provider_id: &str, root: &Path, goal: &str) -> AppResult<Value> {
    let p = crate::provider(services, provider_id).ok_or_else(|| AppError::new(ErrorCode::ProviderNotFound, "That provider no longer exists"))?;
    if !p.enabled {
        return Err(validation(format!("{} is disabled", p.label)));
    }
    if p.kind != "claude-code" && p.kind != "agent-cli" {
        return Err(validation(format!("{} cannot draft plans (needs Claude Code or the Antigravity CLI)", p.label)));
    }
    let outline = {
        let root = root.to_path_buf();
        tokio::task::spawn_blocking(move || project_outline(&root)).await.unwrap_or_default()
    };
    let prompt = build_prompt(&orbyte_core::redact::redact(goal), &outline);
    let token = CancellationToken::new();
    let t2 = token.clone();
    let timer = tokio::spawn(async move {
        tokio::time::sleep(DRAFT_TIMEOUT).await;
        t2.cancel();
    });
    let reply = services.models().complete(ModelRequest { provider: Some(p.id.clone()), prompt, cwd: Some(root.to_path_buf()), isolated: true, model: None }, token.clone()).await;
    timer.abort();
    if token.is_cancelled() {
        return Err(AppError::new(ErrorCode::ProviderFailed, format!("Drafting timed out after {} seconds", DRAFT_TIMEOUT.as_secs())));
    }
    let plan = plan_from_reply(&reply?).map_err(|e| AppError::new(ErrorCode::ProviderFailed, e))?;
    Ok(json!({ "plan": plan, "providerLabel": crate::clip_chars(&p.label, 200) }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_fenced_reply_with_prose_becomes_a_checked_plan_without_agent_choices() {
        let reply = r#"Here is the plan:
```json
{"title":"Discount","routing":{"mode":"by-area"},"nodes":[
 {"id":"plan","title":"Plan: the rule","prompt":"Decide where the rule lives {like this}.","dependsOn":[],"ownedPaths":["docs/discount.md"],"agent":{"kind":"agent-cli","locked":true}},
 {"id":"api","title":"Backend: discount()","prompt":"Add discount() to src/cart.ts","dependsOn":["plan"],"ownedPaths":["src/cart.ts"]},
 {"id":"ui","title":"UI: show the saving","prompt":"Show it on the badge","dependsOn":["api"],"ownedPaths":["src/ui"],"extra":1}
]}
```"#;
        let p = plan_from_reply(reply).unwrap();
        assert_eq!(p["title"], "Discount");
        assert!(p.get("routing").is_none());
        assert_eq!(p["nodes"].as_array().unwrap().len(), 3);
        assert!(p["nodes"][0].get("agent").is_none());
        assert!(p["nodes"][2].get("extra").is_none());
        assert_eq!(p["nodes"][0]["prompt"], "Decide where the rule lives {like this}.");
    }

    #[test]
    fn bad_replies_say_what_was_wrong() {
        assert!(plan_from_reply("Sorry, I can't.").unwrap_err().contains("did not reply with a plan"));
        assert!(plan_from_reply("{\"title\": \"x\", \"nodes\": []}").unwrap_err().contains("no steps"));
        assert!(plan_from_reply("{\"title\": \"x\" \"nodes\": 1}").unwrap_err().contains("not valid JSON"));
        // Two independent steps owning the same file fail the mission check.
        let clash = r#"{"title":"x","nodes":[{"id":"a","title":"A","prompt":"p","ownedPaths":["src/a.ts"]},{"id":"b","title":"B","prompt":"p","ownedPaths":["src/a.ts"]}]}"#;
        assert!(plan_from_reply(clash).unwrap_err().contains("did not pass the check"));
        assert!(plan_from_reply(r#"{"title":"x","nodes":[{"id":"Bad Id","title":"A","prompt":"p"}]}"#).unwrap_err().contains("plan format"));
    }

    #[test]
    fn long_drafts_are_cut_to_the_limit_and_lose_dangling_dependencies() {
        let nodes: Vec<String> = (0..12).map(|i| format!(r#"{{"id":"s{i}","title":"Step {i}","prompt":"p","dependsOn":["s11"]}}"#)).collect();
        let reply = format!(r#"{{"title":"big","nodes":[{}]}}"#, nodes.join(","));
        let p = plan_from_reply(&reply).unwrap();
        assert_eq!(p["nodes"].as_array().unwrap().len(), DRAFT_MAX_STEPS);
        assert!(p["nodes"][0]["dependsOn"].as_array().unwrap().is_empty());
    }

    #[test]
    fn the_outline_skips_build_output_and_secrets() {
        let d = std::env::temp_dir().join(format!("orbyte-outline-{}", std::process::id()));
        std::fs::create_dir_all(d.join("src/ui")).unwrap();
        std::fs::create_dir_all(d.join("node_modules/x")).unwrap();
        std::fs::write(d.join("src/cart.ts"), "").unwrap();
        std::fs::write(d.join(".env.local"), "SECRET=1").unwrap();
        std::fs::write(d.join("package.json"), "{}").unwrap();
        let o = project_outline(&d);
        assert_eq!(o, vec!["package.json", "src/", "src/cart.ts", "src/ui/"]);
        let prompt = build_prompt("Add a discount", &o);
        assert!(prompt.contains("src/cart.ts") && prompt.contains("Add a discount") && !prompt.contains("SECRET"));
        std::fs::remove_dir_all(&d).unwrap();
    }
}
