//! Settings (port of `settings.ts` + the `Settings` schema in `shared/schemas/app.ts`). Each key is stored as JSON
//! and re-validated on read; a bad stored value falls back to its default.
use crate::db::{now_ms, Db};
use once_cell::sync::Lazy;
use orbyte_core::{AppError, ErrorCode, SettingsStore};
use regex::Regex;
use serde_json::{json, Map, Value};

/// Same ids as `EXTENSION_IDS` in `src/shared/extensions.ts`.
pub const EXTENSION_IDS: &[&str] = &[
    "prettier", "eslint", "reactSnippets", "tailwind", "restClient", "autoRenameTag", "pathIntellisense", "flutter", "dart", "reactNative", "expo",
    "docker", "python", "pylance", "jupyter", "copilot", "continue", "cline", "gitlens", "gitGraph", "errorLens", "playwrightTests", "sqltools",
    "excel", "powerpoint", "word", "images",
];
pub const THEMES: &[&str] = &["dark", "light", "system"];
pub const ACCENTS: &[&str] = &["blue", "red", "green", "purple", "amber", "pink", "teal", "mono"];
pub const KEYS: &[&str] = &[
    "theme", "accent", "autoDraft", "autoFetch", "githubClientId", "ideBridge", "leanChat", "autoCompact", "compactAt", "voiceCommands", "voiceKey",
    "updateCheck", "updateDownload", "extensions", "editor",
];

static VOICE_KEY: Lazy<Regex> = Lazy::new(|| Regex::new(r"^(?:(?:Ctrl|Alt|Shift|Meta)\+){1,3}(?:Space|[A-Z0-9]|F(?:[1-9]|1[0-2]))$").unwrap());
static CLIENT_ID: Lazy<Regex> = Lazy::new(|| Regex::new(r"^([A-Za-z0-9._-]{8,64})?$").unwrap());

pub fn default_editor() -> Value {
    json!({ "wordWrap": false, "minimap": false, "fontSize": 13, "tabSize": 2, "autoSave": "off", "stickyScroll": true })
}

/// `DEFAULT_SETTINGS`.
pub fn default_settings() -> Map<String, Value> {
    let v = json!({
        "theme": "system", "accent": "blue", "autoDraft": true, "autoFetch": true, "githubClientId": "", "ideBridge": true,
        "leanChat": true, "autoCompact": true, "compactAt": 75, "voiceCommands": true, "voiceKey": "Ctrl+Alt+Space",
        "updateCheck": false, "updateDownload": false, "extensions": {}, "editor": default_editor(),
    });
    match v {
        Value::Object(m) => m,
        _ => unreachable!(),
    }
}

fn int_in(v: &Value, min: i64, max: i64) -> Result<Value, String> {
    let f = v.as_f64().ok_or("expected number")?;
    if f.fract() != 0.0 || !f.is_finite() {
        return Err("expected int".into());
    }
    let i = f as i64;
    if i < min || i > max {
        return Err(format!("must be between {min} and {max}"));
    }
    Ok(json!(i))
}

fn one_of(v: &Value, allowed: &[&str]) -> Result<Value, String> {
    match v.as_str() {
        Some(s) if allowed.contains(&s) => Ok(v.clone()),
        _ => Err(format!("expected one of {}", allowed.join("|"))),
    }
}

fn boolean(v: &Value) -> Result<Value, String> {
    v.as_bool().map(Value::Bool).ok_or_else(|| "expected boolean".into())
}

fn editor(v: &Value) -> Result<Value, String> {
    let m = v.as_object().ok_or("expected object")?;
    const FIELDS: &[&str] = &["wordWrap", "minimap", "fontSize", "tabSize", "autoSave", "stickyScroll"];
    if let Some(k) = m.keys().find(|k| !FIELDS.contains(&k.as_str())) {
        return Err(format!("unrecognized key {k}"));
    }
    let get = |k: &str| m.get(k).ok_or_else(|| format!("{k} is required"));
    let tab = int_in(get("tabSize")?, 2, 8)?;
    if ![2, 4, 8].contains(&tab.as_i64().unwrap_or(0)) {
        return Err("tabSize must be 2, 4 or 8".into());
    }
    Ok(json!({
        "wordWrap": boolean(get("wordWrap")?)?,
        "minimap": boolean(get("minimap")?)?,
        "fontSize": int_in(get("fontSize")?, 9, 32)?,
        "tabSize": tab,
        "autoSave": one_of(get("autoSave")?, &["off", "afterDelay", "onFocusChange"])?,
        "stickyScroll": boolean(get("stickyScroll")?)?,
    }))
}

/// Validates one settings key (the per-field schema of `Settings`); returns the normalized value.
pub fn validate_key(key: &str, v: &Value) -> Result<Value, String> {
    match key {
        "theme" => one_of(v, THEMES),
        "accent" => one_of(v, ACCENTS),
        "autoDraft" | "autoFetch" | "ideBridge" | "leanChat" | "autoCompact" | "voiceCommands" | "updateCheck" | "updateDownload" => boolean(v),
        "githubClientId" => match v.as_str() {
            Some(s) if CLIENT_ID.is_match(s) => Ok(v.clone()),
            _ => Err("invalid client id".into()),
        },
        "compactAt" => int_in(v, 1, 95),
        "voiceKey" => match v.as_str() {
            Some(s) if VOICE_KEY.is_match(s) => Ok(v.clone()),
            _ => Err("invalid shortcut".into()),
        },
        "extensions" => {
            let m = v.as_object().ok_or("expected object")?;
            let mut out = Map::new();
            for (k, x) in m {
                if !EXTENSION_IDS.contains(&k.as_str()) {
                    return Err(format!("unknown extension {k}"));
                }
                out.insert(k.clone(), boolean(x)?);
            }
            Ok(Value::Object(out))
        }
        "editor" => editor(v),
        _ => Err(format!("unrecognized key {key}")),
    }
}

/// `SettingsPatch.parse`: a strict partial object.
pub fn validate_patch(patch: &Map<String, Value>) -> Result<Map<String, Value>, AppError> {
    let mut out = Map::new();
    for (k, v) in patch {
        let n = validate_key(k, v).map_err(|e| AppError::validation(format!("Invalid request at {k}: {e}")))?;
        out.insert(k.clone(), n);
    }
    Ok(out)
}

/// Defaults overlaid with every valid key of `stored` (unknown or invalid keys are dropped).
pub fn normalize(stored: &Value) -> Value {
    let mut out = default_settings();
    if let Some(m) = stored.as_object() {
        for (k, v) in m {
            if let Ok(n) = validate_key(k, v) {
                out.insert(k.clone(), n);
            }
        }
    }
    Value::Object(out)
}

pub struct DbSettings {
    db: Db,
}

impl DbSettings {
    pub fn new(db: Db) -> Self {
        Self { db }
    }
}

impl SettingsStore for DbSettings {
    fn get(&self) -> Value {
        let mut out = default_settings();
        let guard = self.db.lock();
        let Some(db) = guard.as_ref() else { return Value::Object(out) };
        let rows: Vec<(String, String)> = match db.prepare("SELECT key, value_json FROM settings") {
            Ok(mut s) => s
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                .map(|it| it.filter_map(Result::ok).collect())
                .unwrap_or_default(),
            Err(_) => return Value::Object(out), // e.g. safe mode after a failed first migration: no table yet
        };
        for (k, json) in rows {
            if !KEYS.contains(&k.as_str()) {
                continue;
            }
            if let Ok(v) = serde_json::from_str::<Value>(&json) {
                if let Ok(n) = validate_key(&k, &v) {
                    out.insert(k, n);
                }
            }
        }
        Value::Object(out)
    }

    fn update(&self, patch: Map<String, Value>) -> Result<Value, AppError> {
        let valid = validate_patch(&patch)?;
        {
            let mut guard = self.db.lock();
            let Some(db) = guard.as_mut() else { return Err(AppError::new(ErrorCode::SafeMode, "Settings cannot be saved in safe mode")) };
            let tx = db.transaction().map_err(AppError::internal)?;
            {
                let mut stmt = tx
                    .prepare("INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at")
                    .map_err(AppError::internal)?;
                for (k, v) in &valid {
                    stmt.execute(rusqlite::params![k, v.to_string(), now_ms()]).map_err(AppError::internal)?;
                }
            }
            tx.commit().map_err(AppError::internal)?;
        }
        Ok(self.get())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_fields() {
        assert!(validate_key("theme", &json!("neon")).is_err());
        assert!(validate_key("accent", &json!("chartreuse")).is_err());
        assert!(validate_key("compactAt", &json!(96)).is_err());
        assert_eq!(validate_key("compactAt", &json!(80.0)).unwrap(), json!(80));
        assert!(validate_key("voiceKey", &json!("Ctrl+Alt+Space")).is_ok());
        assert!(validate_key("voiceKey", &json!("Space")).is_err());
        assert!(validate_key("voiceKey", &json!("Ctrl+F13")).is_err());
        assert!(validate_key("githubClientId", &json!("")).is_ok());
        assert!(validate_key("githubClientId", &json!("short")).is_err());
        assert!(validate_key("extensions", &json!({ "eslint": true })).is_ok());
        assert!(validate_key("extensions", &json!({ "nope": true })).is_err());
        let mut ed = default_editor();
        assert!(validate_key("editor", &ed).is_ok());
        ed["tabSize"] = json!(3);
        assert!(validate_key("editor", &ed).is_err());
        assert!(validate_key("editor", &json!({ "wordWrap": true })).is_err());
        assert!(validate_patch(&serde_json::from_value(json!({ "theme": "dark", "fontSize": 99 })).unwrap()).is_err());
    }
}
