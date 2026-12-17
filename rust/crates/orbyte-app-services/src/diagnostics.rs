//! Crash and freeze reports, kept on this PC. A panic writes a redacted crash file under `<userData>/logs`; the
//! `app:diagnostics` channel assembles a redacted, plain-text report (version, OS, settings without identifiers, the
//! last crash files and the window's own recent errors) for the user to read, copy and attach to an issue themselves.
//! Nothing is sent anywhere.
use orbyte_core::redact::redact;
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};

pub const MAX_CRASH_FILES: usize = 10;
const MAX_FILE_CHARS: usize = 4000;

pub fn logs_dir(user_data: &Path) -> PathBuf {
    user_data.join("logs")
}

/// Installs a panic hook that writes a redacted crash file, then runs the previous hook.
pub fn install_panic_hook(user_data: &Path) {
    let dir = logs_dir(user_data);
    let version = env!("CARGO_PKG_VERSION");
    let prev = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let at = info.location().map(|l| format!("{}:{}", l.file(), l.line())).unwrap_or_default();
        let msg = info
            .payload()
            .downcast_ref::<&str>()
            .map(|s| s.to_string())
            .or_else(|| info.payload().downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "panic".into());
        let thread = std::thread::current().name().unwrap_or("unnamed").to_string();
        let text = redact(&format!("Orbyte {version} crashed\nthread: {thread}\nat: {at}\nmessage: {msg}\n"));
        let _ = write_crash(&dir, &text);
        prev(info);
    }));
}

/// Writes one crash file and keeps only the newest MAX_CRASH_FILES.
pub fn write_crash(dir: &Path, text: &str) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(dir)?;
    let ts = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    let path = dir.join(format!("crash-{ts}.txt"));
    std::fs::write(&path, text)?;
    let mut files = crash_files(dir);
    while files.len() > MAX_CRASH_FILES {
        let _ = std::fs::remove_file(files.remove(0));
    }
    Ok(path)
}

/// Crash files, oldest first.
pub fn crash_files(dir: &Path) -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = std::fs::read_dir(dir)
        .map(|r| r.filter_map(|e| e.ok().map(|e| e.path())).filter(|p| p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with("crash-") && n.ends_with(".txt"))).collect())
        .unwrap_or_default();
    v.sort();
    v
}

fn clip(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        s.to_string()
    } else {
        format!("{}…", s.chars().take(max).collect::<String>())
    }
}

/// The report text. `renderer` holds the window's recent errors and freezes (already short lines).
pub fn report(version: &str, user_data: &Path, settings: &Value, renderer: &[String]) -> String {
    let mut out = String::new();
    out.push_str(&format!("Orbyte {version}\nOS: {} {}\n", std::env::consts::OS, std::env::consts::ARCH));
    // Settings, minus anything that identifies the user or an account.
    let mut s: Map<String, Value> = settings.as_object().cloned().unwrap_or_default();
    s.remove("githubClientId");
    s.remove("extensions");
    out.push_str(&format!("Settings: {}\n", Value::Object(s)));
    let files = crash_files(&logs_dir(user_data));
    out.push_str(&format!("\nCrashes kept on this PC: {}\n", files.len()));
    for f in files.iter().rev().take(3) {
        let name = f.file_name().and_then(|n| n.to_str()).unwrap_or("");
        let body = std::fs::read_to_string(f).unwrap_or_default();
        out.push_str(&format!("--- {name}\n{}\n", clip(body.trim(), MAX_FILE_CHARS)));
    }
    out.push_str(&format!("\nWindow errors and freezes (newest last): {}\n", renderer.len()));
    for line in renderer.iter().rev().take(50).rev() {
        out.push_str(&format!("- {}\n", clip(line.trim(), 2000)));
    }
    redact(&out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn keeps_only_the_newest_crash_files() {
        let t = tempfile::tempdir().unwrap();
        for i in 0..(MAX_CRASH_FILES + 3) {
            write_crash(t.path(), &format!("crash {i}")).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(2));
        }
        assert_eq!(crash_files(t.path()).len(), MAX_CRASH_FILES);
    }

    #[test]
    fn report_drops_identifiers_and_redacts_tokens() {
        let t = tempfile::tempdir().unwrap();
        write_crash(&logs_dir(t.path()), "boom with ghp_abcdefghijklmnopqrstuvwxyz0123456789").unwrap();
        let r = report("9.9.9", t.path(), &json!({ "theme": "dark", "githubClientId": "Iv1.secretclient", "extensions": { "x": true } }), &["TypeError: x is undefined".into()]);
        assert!(r.contains("Orbyte 9.9.9") && r.contains("\"theme\":\"dark\"") && r.contains("TypeError: x is undefined"));
        assert!(!r.contains("Iv1.secretclient") && !r.contains("ghp_abcdefghijklmnopqrstuvwxyz0123456789"));
        assert!(r.contains("Crashes kept on this PC: 1"));
    }
}
