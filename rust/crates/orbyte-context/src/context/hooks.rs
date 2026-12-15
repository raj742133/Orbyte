//! OUC-4: an optional Claude Code user-level Stop hook that drops a one-line note into the project's local INBOX.
//! Installing edits the user's own `~/.claude/settings.json`, so it is never done silently: the caller shows the plan
//! first and writes only after an explicit click (`beforeSha` must still match). Uninstall restores the exact prior
//! bytes when nothing changed since; otherwise it removes only our entry.
use crate::sha256_hex;
use orbyte_core::{AppError, AppResult, ErrorCode};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};

pub const HOOK_MARK: &str = "orbyte-context-hook";

/// The script the hook runs. Appends to `<cwd>/.orbyte/context/local/INBOX.md` only if that folder already exists.
pub fn hook_script() -> String {
    [
        format!("// {HOOK_MARK}: written by Orbyte. Safe to delete; uninstall from the Memory panel."),
        "const fs = require('node:fs'); const path = require('node:path');".into(),
        "try {".into(),
        "  const base = path.join(process.cwd(), '.orbyte', 'context');".into(),
        "  if (fs.existsSync(base)) {".into(),
        "    const dir = path.join(base, 'local');".into(),
        "    fs.mkdirSync(dir, { recursive: true });".into(),
        "    fs.appendFileSync(path.join(dir, 'INBOX.md'), 'Claude Code finished a session outside Orbyte at ' + new Date().toISOString() + String.fromCharCode(10));".into(),
        "  }".into(),
        "} catch { /* never block the CLI */ }".into(),
        "process.exit(0);".into(),
    ]
    .join("\n")
        + "\n"
}

#[derive(Debug, Clone, PartialEq)]
pub enum HookPlan {
    Ok { installed: bool, after: String },
    Conflict(String),
}

fn ours(e: &Value) -> bool {
    e.get("hooks").and_then(Value::as_array).is_some_and(|hs| hs.iter().any(|h| h.get("command").and_then(Value::as_str).is_some_and(|c| c.contains(HOOK_MARK))))
}

pub(crate) fn pretty(v: &Value) -> String {
    serde_json::to_string_pretty(v).unwrap_or_default() + "\n"
}

pub fn plan_hook_install(existing: Option<&str>, command: &str) -> HookPlan {
    let mut cfg = Map::new();
    if let Some(text) = existing.filter(|t| !t.trim().is_empty()) {
        match serde_json::from_str::<Value>(text) {
            Ok(Value::Object(m)) => cfg = m,
            Ok(_) => return HookPlan::Conflict("settings.json is not a JSON object. Nothing was changed.".into()),
            Err(_) => return HookPlan::Conflict("settings.json is not valid JSON. Fix it by hand; nothing was changed.".into()),
        }
    }
    let mut hooks = match cfg.get("hooks") {
        None => Map::new(),
        Some(Value::Object(m)) => m.clone(),
        Some(_) => return HookPlan::Conflict("\"hooks\" in settings.json has an unexpected shape. Nothing was changed.".into()),
    };
    let mut stop = match hooks.get("Stop") {
        None => vec![],
        Some(Value::Array(a)) => a.clone(),
        Some(_) => return HookPlan::Conflict("\"hooks.Stop\" has an unexpected shape. Nothing was changed.".into()),
    };
    if stop.iter().any(ours) {
        return HookPlan::Ok { installed: true, after: existing.unwrap_or("").to_string() };
    }
    stop.push(json!({ "hooks": [{ "type": "command", "command": command }] }));
    hooks.insert("Stop".into(), Value::Array(stop));
    cfg.insert("hooks".into(), Value::Object(hooks));
    HookPlan::Ok { installed: false, after: pretty(&Value::Object(cfg)) }
}

/// Removes only our Stop entry; used when the file changed after we wrote it.
pub fn strip_our_hook(existing: &str) -> Option<String> {
    let mut cfg: Value = serde_json::from_str(existing).ok()?;
    let hooks = cfg.get_mut("hooks")?.as_object_mut()?;
    let stop = hooks.get("Stop")?.as_array()?.clone();
    if !stop.iter().any(ours) {
        return None;
    }
    let rest: Vec<Value> = stop.into_iter().filter(|e| !ours(e)).collect();
    if rest.is_empty() {
        hooks.remove("Stop");
        if hooks.is_empty() {
            cfg.as_object_mut()?.remove("hooks");
        }
    } else {
        hooks.insert("Stop".into(), Value::Array(rest));
    }
    Some(pretty(&cfg))
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Backup {
    original: Option<String>,
    wrote_sha: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HookStatus {
    pub settings_path: String,
    pub installed: bool,
    pub after: Option<String>,
    pub before_sha: Option<String>,
    pub conflict: Option<String>,
}

pub struct HookManager {
    pub settings_path: PathBuf,
    pub data_dir: PathBuf,
}

fn read_opt(p: &Path) -> AppResult<Option<String>> {
    match std::fs::read_to_string(p) {
        Ok(s) => Ok(Some(s)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(AppError::internal(e)),
    }
}

impl HookManager {
    fn script_path(&self) -> PathBuf {
        self.data_dir.join(format!("{HOOK_MARK}.cjs"))
    }
    fn backup_path(&self) -> PathBuf {
        self.data_dir.join(format!("{HOOK_MARK}.backup.json"))
    }
    fn command(&self) -> String {
        format!("node \"{}\"", self.script_path().display())
    }

    pub fn status(&self) -> AppResult<HookStatus> {
        let before = read_opt(&self.settings_path)?;
        let before_sha = before.as_ref().map(sha256_hex);
        let settings_path = self.settings_path.display().to_string();
        Ok(match plan_hook_install(before.as_deref(), &self.command()) {
            HookPlan::Conflict(c) => HookStatus { settings_path, installed: false, after: None, before_sha, conflict: Some(c) },
            HookPlan::Ok { installed, after } => HookStatus { settings_path, installed, after: (!installed).then_some(after), before_sha, conflict: None },
        })
    }

    pub fn install(&self, before_sha: Option<&str>) -> AppResult<HookStatus> {
        let before = read_opt(&self.settings_path)?;
        if before.as_ref().map(sha256_hex).as_deref() != before_sha {
            return Err(AppError::new(ErrorCode::Conflict, "settings.json changed since you reviewed it. Review again."));
        }
        match plan_hook_install(before.as_deref(), &self.command()) {
            HookPlan::Conflict(c) => return Err(AppError::new(ErrorCode::Conflict, c)),
            HookPlan::Ok { installed: false, after } => {
                std::fs::create_dir_all(&self.data_dir)?;
                std::fs::write(self.script_path(), hook_script())?;
                let bk = Backup { original: before, wrote_sha: sha256_hex(&after) };
                std::fs::write(self.backup_path(), serde_json::to_string(&bk).map_err(AppError::internal)?)?;
                if let Some(dir) = self.settings_path.parent() {
                    std::fs::create_dir_all(dir)?;
                }
                std::fs::write(&self.settings_path, after)?;
            }
            HookPlan::Ok { installed: true, .. } => {}
        }
        self.status()
    }

    pub fn uninstall(&self) -> AppResult<&'static str> {
        let cur = read_opt(&self.settings_path)?;
        let bk: Option<Backup> = read_opt(&self.backup_path())?.and_then(|t| serde_json::from_str(&t).ok());
        let mut result = "nothing";
        if let Some(cur) = cur {
            match bk {
                Some(bk) if sha256_hex(&cur) == bk.wrote_sha => {
                    match bk.original {
                        None => {
                            let _ = std::fs::remove_file(&self.settings_path);
                        }
                        Some(o) => std::fs::write(&self.settings_path, o)?,
                    }
                    result = "exact";
                }
                _ => {
                    if let Some(stripped) = strip_our_hook(&cur) {
                        std::fs::write(&self.settings_path, stripped)?;
                        result = "entry-only";
                    }
                }
            }
        }
        let _ = std::fs::remove_file(self.backup_path());
        let _ = std::fs::remove_file(self.script_path());
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mgr(d: &Path) -> HookManager {
        HookManager { settings_path: d.join(".claude").join("settings.json"), data_dir: d.join("hooks") }
    }

    #[test]
    fn install_then_uninstall_restores_exact_bytes() {
        let d = tempfile::tempdir().unwrap();
        let m = mgr(d.path());
        std::fs::create_dir_all(d.path().join(".claude")).unwrap();
        let orig = "{\"model\":\"x\",\"hooks\":{\"Stop\":[{\"hooks\":[{\"type\":\"command\",\"command\":\"echo hi\"}]}]}}";
        std::fs::write(&m.settings_path, orig).unwrap();
        let st = m.status().unwrap();
        assert!(!st.installed);
        let after = st.after.clone().unwrap();
        assert!(after.find("\"model\"").unwrap() < after.find("\"hooks\"").unwrap(), "key order kept");
        assert!(after.contains("echo hi") && after.contains(HOOK_MARK));
        assert_eq!(m.install(Some("0".repeat(64).as_str())).unwrap_err().code, ErrorCode::Conflict);
        let st2 = m.install(st.before_sha.as_deref()).unwrap();
        assert!(st2.installed && st2.after.is_none());
        assert!(m.script_path().exists());
        assert_eq!(m.uninstall().unwrap(), "exact");
        assert_eq!(std::fs::read_to_string(&m.settings_path).unwrap(), orig);
        assert!(!m.script_path().exists());
    }

    #[test]
    fn uninstall_after_an_edit_removes_only_our_entry_and_missing_file_is_removed() {
        let d = tempfile::tempdir().unwrap();
        let m = mgr(d.path());
        let st = m.status().unwrap();
        assert_eq!(st.before_sha, None);
        m.install(None).unwrap();
        let mut v: Value = serde_json::from_str(&std::fs::read_to_string(&m.settings_path).unwrap()).unwrap();
        v["theme"] = json!("dark");
        std::fs::write(&m.settings_path, v.to_string()).unwrap();
        assert_eq!(m.uninstall().unwrap(), "entry-only");
        let left: Value = serde_json::from_str(&std::fs::read_to_string(&m.settings_path).unwrap()).unwrap();
        assert_eq!(left, json!({ "theme": "dark" }));

        let d2 = tempfile::tempdir().unwrap();
        let m2 = mgr(d2.path());
        m2.install(None).unwrap();
        assert_eq!(m2.uninstall().unwrap(), "exact");
        assert!(!m2.settings_path.exists());
    }

    #[test]
    fn bad_settings_are_conflicts() {
        assert!(matches!(plan_hook_install(Some("[1]"), "c"), HookPlan::Conflict(_)));
        assert!(matches!(plan_hook_install(Some("{nope"), "c"), HookPlan::Conflict(_)));
        assert!(matches!(plan_hook_install(Some("{\"hooks\":[]}"), "c"), HookPlan::Conflict(_)));
        assert!(matches!(plan_hook_install(Some("{\"hooks\":{\"Stop\":{}}}"), "c"), HookPlan::Conflict(_)));
    }
}
