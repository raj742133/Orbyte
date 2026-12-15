//! Handler-level tests through `Router::dispatch` (ports of `tests/integration/settings-secrets.test.ts` and the
//! handler parts of the unit tests).
use super::*;
use crate::secrets::tests::FakeEnc;
use crate::secrets::Encryptor;
use base64::Engine;
use orbyte_core::{RecordingEmitter, Shell};
use std::sync::atomic::{AtomicBool, Ordering};

const PLAINTEXT: &str = "sk-test-PLAINTEXT-must-never-hit-disk-0123456789";

/// Answers `confirm` with `approve` and records each question; everything else is a no-op.
struct TestShell {
    approve: AtomicBool,
    asked: Mutex<Vec<String>>,
    windows: Mutex<Vec<(String, Value)>>,
    opened: Mutex<Vec<String>>,
}
#[async_trait::async_trait]
impl Shell for TestShell {
    async fn pick_folder(&self) -> Option<PathBuf> {
        None
    }
    fn open_external(&self, url: &str) -> Result<(), AppError> {
        self.opened.lock().push(url.into());
        Ok(())
    }
    fn reveal(&self, _p: &Path) -> Result<(), AppError> {
        Ok(())
    }
    fn window(&self, action: &str, arg: Value) -> Result<Value, AppError> {
        self.windows.lock().push((action.into(), arg.clone()));
        if action == "confirm" {
            let verb = if arg["buttons"][0] == "Save secret" { "store" } else { "delete" };
            let label = arg["detail"].as_str().unwrap_or("").trim_start_matches("Label: ").to_string();
            self.asked.lock().push(format!("{verb}:{label}"));
            return Ok(Value::Bool(self.approve.load(Ordering::SeqCst)));
        }
        Ok(Value::Null)
    }
}

struct Boot {
    dir: PathBuf,
    h: AppServicesHandles,
    services: Arc<Services>,
    shell: Arc<TestShell>,
    router: Router,
}

impl Boot {
    async fn call(&self, channel: &str, payload: Value) -> Value {
        self.router.dispatch(&self.services, channel, true, payload).await
    }
    fn close(self) -> PathBuf {
        self.h.close();
        self.dir
    }
}

fn tmp() -> PathBuf {
    let d = tempfile::Builder::new().prefix("orbyte-int-").tempdir().unwrap();
    d.keep()
}

fn boot_with(dir: PathBuf, enc: Arc<dyn secrets::Encryptor>, approve: bool) -> Boot {
    let h = open_with(&dir, enc);
    let services = Services::new(Arc::new(RecordingEmitter::default()), h.settings.clone(), h.secrets.clone(), dir.clone(), dir.clone());
    let shell = Arc::new(TestShell { approve: AtomicBool::new(approve), asked: Mutex::new(vec![]), windows: Mutex::new(vec![]), opened: Mutex::new(vec![]) });
    services.set_shell(shell.clone());
    attach(&services, &h);
    let mut router = Router::new();
    register(&mut router);
    Boot { dir, h, services, shell, router }
}

fn boot() -> Boot {
    boot_with(tmp(), Arc::new(FakeEnc(true)), true)
}

fn defaults() -> Value {
    Value::Object(settings::default_settings())
}

fn files_under(dir: &Path) -> Vec<PathBuf> {
    let mut out = vec![];
    for e in std::fs::read_dir(dir).unwrap().flatten() {
        let p = e.path();
        if p.is_dir() {
            out.extend(files_under(&p));
        } else {
            out.push(p);
        }
    }
    out
}

fn contains(hay: &[u8], needle: &[u8]) -> bool {
    hay.windows(needle.len()).any(|w| w == needle)
}

#[tokio::test]
async fn settings_defaults_round_trip_and_restart() {
    let a = boot();
    assert_eq!(a.call("settings:get", Value::Null).await, json!({ "ok": true, "data": defaults() }));
    let mut want = defaults();
    want["theme"] = json!("light");
    want["accent"] = json!("teal");
    assert_eq!(a.call("settings:update", json!({ "theme": "light", "accent": "teal" })).await, json!({ "ok": true, "data": want }));
    assert!(a.shell.windows.lock().iter().any(|(k, v)| k == "theme" && v == "light"));
    let dir = a.close();
    let b = boot_with(dir, Arc::new(FakeEnc(true)), true);
    assert_eq!(b.call("settings:get", Value::Null).await, json!({ "ok": true, "data": want }));
}

#[tokio::test]
async fn settings_rejects_invalid_and_keeps_stored() {
    let a = boot();
    a.call("settings:update", json!({ "theme": "dark" })).await;
    for bad in [json!({ "theme": "neon" }), json!({ "accent": "chartreuse" }), json!({ "theme": "dark", "fontSize": 99 }), json!("dark"), Value::Null, json!([])] {
        let r = a.call("settings:update", bad.clone()).await;
        assert_eq!(r["code"], "VALIDATION", "{bad}");
    }
    let mut want = defaults();
    want["theme"] = json!("dark");
    assert_eq!(a.call("settings:get", Value::Null).await["data"], want);
}

#[tokio::test]
async fn settings_tampered_rows_fall_back() {
    let a = boot();
    a.h.db.lock().as_ref().unwrap().execute_batch("INSERT INTO settings VALUES ('theme', '\"<script>\"', 1), ('accent', 'not json', 1), ('evil', '1', 1)").unwrap();
    assert_eq!(a.call("settings:get", Value::Null).await, json!({ "ok": true, "data": defaults() }));
}

#[tokio::test]
async fn secrets_store_only_ciphertext() {
    let a = boot();
    let res = a.call("secrets:store", json!({ "label": "Test key", "providerId": "test", "value": PLAINTEXT })).await;
    assert_eq!(res["ok"], true);
    assert_eq!(res["data"]["label"], "Test key");
    assert_eq!(res["data"]["providerId"], "test");
    assert!(!res.to_string().contains(PLAINTEXT));
    let list = a.call("secrets:list", Value::Null).await;
    assert_eq!(list["data"].as_array().unwrap().len(), 1);
    assert!(!list.to_string().contains(PLAINTEXT));
    assert!(!list.to_string().to_lowercase().contains("cipher"));
    let dir = a.close();
    for f in files_under(&dir) {
        assert!(!contains(&std::fs::read(&f).unwrap(), PLAINTEXT.as_bytes()), "{}", f.display());
    }
}

#[tokio::test]
async fn secrets_reveal_and_redaction() {
    let a = boot();
    let value = "sk-test-REVEAL-only-in-main-0123456789";
    let res = a.call("secrets:store", json!({ "label": "k", "providerId": "p", "value": value })).await;
    let id = res["data"]["id"].as_str().unwrap().to_string();
    assert_eq!(a.h.secret_service.reveal(&id).unwrap(), value);
    assert!(!redact::redact(&format!("401 for {value}")).contains(value));
    // The name-based view other crates use.
    assert_eq!(a.h.secrets.get("p").unwrap().as_deref(), Some(value));
    assert_eq!(a.h.secrets.get("nope").unwrap(), None);
}

#[tokio::test]
async fn secrets_refused_without_os_encryption() {
    let a = boot_with(tmp(), Arc::new(FakeEnc(false)), true);
    assert_eq!(a.call("secrets:status", Value::Null).await, json!({ "ok": true, "data": { "available": false } }));
    assert_eq!(a.call("secrets:store", json!({ "label": "k", "providerId": "p", "value": PLAINTEXT })).await["code"], "SECRETS_UNAVAILABLE");
    assert_eq!(a.call("secrets:list", Value::Null).await, json!({ "ok": true, "data": [] }));
}

#[tokio::test]
async fn secrets_delete_by_id() {
    let a = boot();
    let res = a.call("secrets:store", json!({ "label": "k", "providerId": "p", "value": PLAINTEXT })).await;
    let id = res["data"]["id"].as_str().unwrap().to_string();
    assert_eq!(a.call("secrets:delete", json!({ "id": id })).await, json!({ "ok": true, "data": { "deleted": true } }));
    assert_eq!(a.call("secrets:delete", json!({ "id": id })).await, json!({ "ok": true, "data": { "deleted": false } }));
    assert_eq!(a.call("secrets:list", Value::Null).await, json!({ "ok": true, "data": [] }));
    assert_eq!(*a.shell.asked.lock(), vec!["store:k", "delete:k"]);
    assert_eq!(a.call("secrets:delete", json!({ "id": "not-a-uuid" })).await["code"], "VALIDATION");
    assert_eq!(a.call("secrets:store", json!({ "label": "  ", "providerId": "p", "value": "x" })).await["code"], "VALIDATION");
}

#[tokio::test]
async fn secrets_declined_confirmation_changes_nothing() {
    let a = boot();
    let res = a.call("secrets:store", json!({ "label": "keep", "providerId": "p", "value": PLAINTEXT })).await;
    let id = res["data"]["id"].as_str().unwrap().to_string();
    let dir = a.close();
    let b = boot_with(dir, Arc::new(FakeEnc(true)), false);
    assert_eq!(b.call("secrets:store", json!({ "label": "new", "providerId": "p", "value": "sk-declined-0123456789" })).await["code"], "PERMISSION_DENIED");
    assert_eq!(b.call("secrets:delete", json!({ "id": id })).await["code"], "PERMISSION_DENIED");
    let labels: Vec<String> = b.call("secrets:list", Value::Null).await["data"].as_array().unwrap().iter().map(|s| s["label"].as_str().unwrap().to_string()).collect();
    assert_eq!(labels, vec!["keep"]);
    assert_eq!(*b.shell.asked.lock(), vec!["store:new", "delete:keep"]);
}

#[tokio::test]
async fn secret_from_earlier_run_is_redacted_from_startup() {
    // Matches no built-in pattern and is written straight to the DB, so only startup registration can catch it.
    let shapeless = "correct horse battery staple 4417 zq";
    let dir = tmp();
    {
        let h = open_with(&dir, Arc::new(FakeEnc(true)));
        let cipher = base64::engine::general_purpose::STANDARD.encode(FakeEnc(true).encrypt(shapeless).unwrap());
        h.db.lock().as_ref().unwrap().execute("INSERT INTO secret_refs VALUES ('00000000-0000-4000-8000-000000000001', 'k', 'p', ?, 1)", [cipher]).unwrap();
        h.close();
    }
    assert!(redact::redact(&format!("pw {shapeless}")).contains(shapeless));
    let h = open_with(&dir, Arc::new(FakeEnc(true)));
    assert_eq!(h.secret_service.register_all(), 1);
    assert!(!redact::redact(&format!("pw {shapeless}")).contains(shapeless));
}

fn cipher_of(b: &Boot, id: &str) -> String {
    b.h.db.lock().as_ref().unwrap().query_row("SELECT ciphertext_b64 FROM secret_refs WHERE id = ?", [id], |r| r.get(0)).unwrap()
}

#[tokio::test]
async fn deleted_secret_leaves_no_ciphertext() {
    let a = boot();
    let res = a.call("secrets:store", json!({ "label": "k", "providerId": "p", "value": PLAINTEXT })).await;
    let id = res["data"]["id"].as_str().unwrap().to_string();
    let c = cipher_of(&a, &id);
    assert_eq!(a.call("secrets:delete", json!({ "id": id })).await["data"]["deleted"], true);
    let dir = a.close();
    let files = files_under(&dir);
    assert!(!files.is_empty());
    for f in files {
        assert!(!contains(&std::fs::read(&f).unwrap(), c.as_bytes()), "{}", f.display());
    }
}

#[tokio::test]
async fn delete_scrubs_backups_and_keeps_others() {
    let a = boot();
    let keep = a.call("secrets:store", json!({ "label": "keep", "providerId": "p", "value": "sk-keep-0123456789-abcdefghij" })).await;
    let gone = a.call("secrets:store", json!({ "label": "gone", "providerId": "p", "value": PLAINTEXT })).await;
    let keep_id = keep["data"]["id"].as_str().unwrap().to_string();
    let id = gone["data"]["id"].as_str().unwrap().to_string();
    let c = cipher_of(&a, &id);
    let file = a.dir.join(db::DB_FILE);
    let backups = a.dir.join("backups");
    let (b1, b2) = {
        let g = a.h.db.lock();
        let db = g.as_ref().unwrap();
        (db::backup_database(db, &file, &backups, 1, 1).unwrap(), db::backup_database(db, &file, &backups, 2, 1).unwrap())
    };
    for b in [&b1, &b2] {
        assert!(contains(&std::fs::read(b).unwrap(), c.as_bytes()), "precondition");
    }
    assert_eq!(a.call("secrets:delete", json!({ "id": id })).await["data"]["deleted"], true);
    let stray: Vec<_> = std::fs::read_dir(&backups).unwrap().flatten().filter(|e| !e.file_name().to_string_lossy().ends_with(".bak")).collect();
    assert!(stray.is_empty());
    for b in [&b1, &b2] {
        assert!(!contains(&std::fs::read(b).unwrap(), c.as_bytes()));
        let copy = rusqlite::Connection::open_with_flags(b, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let ids: Vec<String> = copy.prepare("SELECT id FROM secret_refs").unwrap().query_map([], |r| r.get(0)).unwrap().map(|x| x.unwrap()).collect();
        assert_eq!(ids, vec![keep_id.clone()]);
    }
}

#[tokio::test]
async fn safe_mode_db_blocks_writes_and_hides_paths() {
    let dir = tmp();
    std::fs::write(dir.join(db::DB_FILE), "this is definitely not an sqlite database ".repeat(200)).unwrap();
    let a = boot_with(dir.clone(), Arc::new(FakeEnc(true)), true);
    assert!(a.services.safe_mode());
    let info = a.call("app:getInfo", Value::Null).await;
    assert_eq!(info["data"]["safeMode"], true);
    let reason = info["data"]["safeModeReason"].as_str().unwrap();
    assert!(reason.contains("<userData>") && !reason.contains(&dir.to_string_lossy().into_owned()), "{reason}");
    assert_eq!(a.call("settings:get", Value::Null).await["data"], defaults());
    assert_eq!(a.call("settings:update", json!({ "theme": "dark" })).await["code"], "SAFE_MODE");
    assert_eq!(a.call("secrets:list", Value::Null).await["data"], json!([]));
}

#[tokio::test]
async fn permissions_match_the_contract() {
    let a = boot();
    let contract: Value = serde_json::from_str(orbyte_core::CONTRACT_JSON).unwrap();
    let mine: Vec<String> = a.router.channels().map(String::from).collect();
    assert_eq!(mine.len(), 21);
    a.services.set_safe_mode(true);
    for ch in contract["channels"].as_array().unwrap() {
        let name = ch["name"].as_str().unwrap();
        if !mine.iter().any(|m| m == name) {
            continue;
        }
        // In safe mode the router refuses write channels before validation; read channels get past it.
        let code = a.call(name, json!({ "__bad": 1 })).await["code"].clone();
        assert_eq!(code == "SAFE_MODE", ch["perm"] == "write", "{name}");
    }
    for m in &mine {
        assert!(contract["channels"].as_array().unwrap().iter().any(|c| c["name"] == m.as_str()), "{m} not in contract");
    }
}

#[tokio::test]
async fn app_info_tools_docs_attention() {
    let a = boot();
    let st = state(&a.services);
    *st.resolve.write() = Arc::new(|n| (n == "git").then(|| PathBuf::from("C:/bin/git.exe")));
    let info = a.call("app:getInfo", Value::Null).await;
    assert_eq!(info["data"]["safeMode"], false);
    assert_eq!(info["data"]["safeModeReason"], Value::Null);
    assert_eq!(info["data"]["platform"], update::platform());
    assert_eq!(a.call("app:checkTools", Value::Null).await["data"], json!({ "claude": false, "agy": false, "git": true }));
    assert_eq!(a.call("app:openDocs", json!({ "page": "agy-cli" })).await["data"], json!({ "opened": true }));
    assert_eq!(*a.shell.opened.lock(), vec!["https://antigravity.google/docs/cli"]);
    assert_eq!(a.call("app:openDocs", json!({ "page": "evil" })).await["code"], "VALIDATION");
    assert_eq!(a.call("app:attention", json!({ "waiting": 2, "done": 0, "failed": 0 })).await["data"], json!({ "ok": true }));
    let w = a.shell.windows.lock().iter().rev().find(|(k, _)| k == "attention").unwrap().1.clone();
    assert_eq!(w, json!({ "badge": 2, "flash": true, "notify": "2 sessions need you." }));
    a.call("app:attention", json!({ "waiting": 2, "done": 0, "failed": 0 })).await;
    let w = a.shell.windows.lock().iter().rev().find(|(k, _)| k == "attention").unwrap().1.clone();
    assert_eq!(w, json!({ "badge": 2, "flash": false, "notify": null }));
    assert_eq!(a.call("app:attention", json!({ "waiting": 1000, "done": 0, "failed": 0 })).await["code"], "VALIDATION");
    assert_eq!(a.call("app:setTranslucent", json!({ "on": true })).await["data"], json!({ "applied": false }));
}

#[tokio::test]
async fn update_handlers_use_the_http_seam() {
    let a = boot();
    let st = state(&a.services);
    *st.version.write() = "0.1.0".into();
    *st.http.write() = Arc::new(update::tests::Reply(Ok((200, json!({ "tag_name": "v0.1.0", "html_url": "https://github.com/raj742133/Orbyte/releases/tag/v0.1.0" })))));
    let r = a.call("app:checkUpdate", Value::Null).await;
    assert_eq!(r["data"], json!({ "current": "0.1.0", "latest": "0.1.0", "newer": false, "url": "https://github.com/raj742133/Orbyte/releases/tag/v0.1.0", "note": "You have the latest version." }));
    let r = a.call("app:installUpdate", Value::Null).await;
    assert_eq!(r["data"], json!({ "started": false, "note": "No newer installer for this computer is in the latest release." }));
}

#[tokio::test]
async fn projects_open_list_close() {
    let a = boot();
    let p = a.call("projects:open", Value::Null).await;
    assert_eq!(p["data"], json!({ "id": "p1", "name": null, "agents": 0, "terminals": 0, "previewActive": false }));
    let folder = a.dir.join("my-app");
    std::fs::create_dir_all(&folder).unwrap();
    a.services.set_root("p1", Some(folder.clone()));
    let list = a.call("projects:list", Value::Null).await;
    assert_eq!(list["data"][0]["id"], "default");
    assert_eq!(list["data"][1], json!({ "id": "p1", "name": "my-app", "agents": 0, "terminals": 0, "previewActive": false }));
    assert_eq!(projects::saved_project_roots(&a.dir), vec![folder]);
    assert_eq!(a.call("projects:close", json!({ "id": "p1" })).await["data"], json!({ "closed": true }));
    assert!(a.services.root("p1").is_none());
    assert_eq!(a.call("projects:close", json!({ "id": "p1" })).await["data"], json!({ "closed": false }));
    assert_eq!(a.call("projects:close", json!({ "id": "default" })).await["data"], json!({ "closed": true }));
    assert_eq!(a.call("projects:close", json!({ "id": "../x" })).await["code"], "VALIDATION");
    assert_eq!(a.call("projects:list", Value::Null).await["data"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn storage_and_usage_handlers() {
    let a = boot();
    std::fs::create_dir_all(a.dir.join("updates")).unwrap();
    std::fs::write(a.dir.join("updates/setup.exe"), vec![0u8; 500]).unwrap();
    let u = a.call("storage:usage", Value::Null).await;
    let areas = u["data"].as_array().unwrap();
    assert_eq!(areas.len(), 9);
    assert_eq!(areas[1]["bytes"], 500);
    assert!(areas[4]["bytes"].as_u64().unwrap() > 0); // the live database
    let c = a.call("storage:clean", json!({ "ids": ["updates"] })).await;
    assert_eq!(c["data"]["freed"], 500);
    assert_eq!(a.call("storage:clean", json!({ "ids": [] })).await["code"], "VALIDATION");
    assert_eq!(a.call("storage:clean", json!({ "ids": ["database"] })).await["code"], "VALIDATION");

    let st = state(&a.services);
    *st.resolve.write() = Arc::new(|_| None);
    assert_eq!(a.call("usage:agy", Value::Null).await["data"], json!({ "available": false, "message": "The Antigravity CLI (agy) was not found on PATH." }));
    *st.claude_credentials.write() = Arc::new(|| Box::pin(async { None }));
    let q = a.call("usage:claude", Value::Null).await;
    assert_eq!(q["data"]["available"], false);
}
