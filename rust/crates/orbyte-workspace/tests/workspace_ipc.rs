// Ports tests/integration/workspace-ipc.test.ts (workspace channels; git channels belong to orbyte-git):
// open, list, read, save with the loaded hash, path security at the IPC boundary, files/search, safe mode.
use orbyte_core::{RecordingEmitter, Router, Services, Shell};
use orbyte_workspace::{set_trash_mode, TrashMode};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

struct Picker(Option<PathBuf>);
#[async_trait::async_trait]
impl Shell for Picker {
    async fn pick_folder(&self) -> Option<PathBuf> {
        self.0.clone()
    }
    fn open_external(&self, _: &str) -> Result<(), orbyte_core::AppError> {
        Ok(())
    }
    fn reveal(&self, _: &Path) -> Result<(), orbyte_core::AppError> {
        Ok(())
    }
    fn window(&self, _: &str, _: Value) -> Result<Value, orbyte_core::AppError> {
        Ok(Value::Null)
    }
}

struct Fx {
    _tmp: tempfile::TempDir,
    dir: PathBuf,
    s: Arc<Services>,
    r: Router,
}

fn setup_with(pick: bool, trash: bool) -> Fx {
    let tmp = tempfile::Builder::new().prefix("orbyte-wsipc-").tempdir().unwrap();
    let dir = dunce::canonicalize(tmp.path()).unwrap();
    let s = Services::for_tests();
    s.set_shell(Arc::new(Picker(pick.then(|| dir.clone()))));
    set_trash_mode(
        &s,
        if trash { TrashMode::Custom(Arc::new(|abs: &Path| { if abs.is_dir() { fs::remove_dir_all(abs) } else { fs::remove_file(abs) }.map_err(orbyte_core::AppError::internal) })) } else { TrashMode::Disabled },
    );
    let mut r = Router::new();
    orbyte_workspace::register(&mut r);
    Fx { _tmp: tmp, dir, s, r }
}
fn setup() -> Fx {
    setup_with(true, true)
}

impl Fx {
    async fn call(&self, c: &str, p: Value) -> Value {
        self.r.dispatch(&self.s, c, true, p).await
    }
    fn put(&self, rel: &str, data: impl AsRef<[u8]>) {
        fs::write(self.dir.join(rel), data).unwrap();
    }
}

fn code(v: &Value) -> &str {
    v["code"].as_str().unwrap_or("")
}

#[tokio::test(flavor = "multi_thread")]
async fn mkdir_rename_delete() {
    let f = setup();
    f.put("a.txt", "a");
    f.put("b.txt", "b");
    fs::create_dir(f.dir.join("sub")).unwrap();
    f.call("workspace:open", Value::Null).await;
    assert_eq!(f.call("workspace:mkdir", json!({ "path": "newdir" })).await, json!({ "ok": true, "data": { "ok": true } }));
    assert!(f.dir.join("newdir").exists());
    assert_eq!(code(&f.call("workspace:mkdir", json!({ "path": "newdir" })).await), "CONFLICT");
    assert_eq!(code(&f.call("workspace:mkdir", json!({ "path": "missing/x" })).await), "NOT_FOUND");
    assert_eq!(code(&f.call("workspace:mkdir", json!({ "path": "" })).await), "PATH_REJECTED");
    assert_eq!(f.call("workspace:rename", json!({ "from": "a.txt", "to": "c.txt" })).await["ok"], true);
    assert!(f.dir.join("c.txt").exists());
    assert_eq!(code(&f.call("workspace:rename", json!({ "from": "c.txt", "to": "b.txt" })).await), "CONFLICT");
    assert_eq!(fs::read_to_string(f.dir.join("b.txt")).unwrap(), "b");
    assert_eq!(code(&f.call("workspace:rename", json!({ "from": "sub", "to": "sub/inner" })).await), "PATH_REJECTED");
    assert_eq!(code(&f.call("workspace:rename", json!({ "from": "nope", "to": "x" })).await), "NOT_FOUND");
    assert_eq!(code(&f.call("workspace:rename", json!({ "from": "c.txt", "to": "../out.txt" })).await), "PATH_REJECTED");
    assert_eq!(f.call("workspace:delete", json!({ "path": "c.txt" })).await["ok"], true);
    assert!(!f.dir.join("c.txt").exists());
    assert_eq!(code(&f.call("workspace:delete", json!({ "path": "c.txt" })).await), "NOT_FOUND");
    assert_eq!(code(&f.call("workspace:delete", json!({ "path": "" })).await), "PATH_REJECTED");
}

#[tokio::test(flavor = "multi_thread")]
async fn no_trash_and_safe_mode() {
    let f = setup_with(true, false);
    f.put("a.txt", "a");
    f.call("workspace:open", Value::Null).await;
    assert_eq!(f.call("workspace:delete", json!({ "path": "a.txt" })).await["ok"], false);
    assert!(f.dir.join("a.txt").exists());
    let f = setup();
    f.put("a.txt", "a");
    f.call("workspace:open", Value::Null).await;
    f.s.set_safe_mode(true);
    for (c, p) in [("workspace:mkdir", json!({ "path": "z" })), ("workspace:rename", json!({ "from": "a.txt", "to": "q" })), ("workspace:delete", json!({ "path": "a.txt" }))] {
        assert_eq!(code(&f.call(c, p).await), "SAFE_MODE");
    }
    assert!(f.dir.join("a.txt").exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn requires_open_folder_and_cancelled_picker_keeps_none() {
    let f = setup_with(false, true);
    let v = f.call("workspace:list", json!({ "path": "" })).await;
    assert_eq!(code(&v), "NO_WORKSPACE");
    assert_eq!(v["message"], "No folder is open");
    assert_eq!(f.call("workspace:open", Value::Null).await, json!({ "ok": true, "data": null }));
    assert_eq!(f.call("workspace:current", json!({})).await, json!({ "ok": true, "data": null }));
}

#[tokio::test(flavor = "multi_thread")]
async fn open_list_read_save_and_stale_hash() {
    let f = setup();
    f.put("a.txt", "one\r\n");
    let v = f.call("workspace:open", Value::Null).await;
    assert_eq!(v["data"]["root"], f.dir.to_string_lossy().as_ref());
    assert_eq!(v["data"]["name"], f.dir.file_name().unwrap().to_string_lossy().as_ref());
    assert_eq!(f.call("workspace:current", Value::Null).await, v);
    let l = f.call("workspace:list", json!({ "path": "" })).await;
    assert_eq!(l["data"]["entries"], json!([{ "name": "a.txt", "path": "a.txt", "kind": "file" }]));
    assert_eq!(l["data"]["truncated"], false);
    let r = f.call("workspace:read", json!({ "path": "a.txt" })).await;
    assert_eq!(r["data"]["eol"], "crlf");
    assert_eq!(r["data"]["encoding"], "utf8");
    let hash = r["data"]["hash"].as_str().unwrap().to_string();
    let w = f.call("workspace:write", json!({ "path": "a.txt", "content": "one\ntwo\n", "expectedHash": hash })).await;
    assert_eq!(w["ok"], true, "{w}");
    assert_eq!(w["data"]["size"], 10);
    assert_eq!(fs::read_to_string(f.dir.join("a.txt")).unwrap(), "one\r\ntwo\r\n");
    assert_eq!(code(&f.call("workspace:write", json!({ "path": "a.txt", "content": "x", "expectedHash": hash })).await), "CONFLICT");
    // expectedHash is required (nullable) and must be a sha256.
    assert_eq!(code(&f.call("workspace:write", json!({ "path": "a.txt", "content": "x" })).await), "VALIDATION");
    assert_eq!(code(&f.call("workspace:write", json!({ "path": "a.txt", "content": "x", "expectedHash": "abc" })).await), "VALIDATION");
    assert_eq!(code(&f.call("workspace:read", json!({ "path": "a.txt", "extra": 1 })).await), "VALIDATION");
    assert_eq!(code(&f.call("workspace:read", json!({ "path": "x".repeat(1025) })).await), "VALIDATION");
    let b = f.call("workspace:readBinary", json!({ "path": "a.txt" })).await;
    assert_eq!(b["data"], json!({ "path": "a.txt", "base64": "b25lDQp0d28NCg==", "size": 10 }));
}

#[tokio::test(flavor = "multi_thread")]
async fn rejects_traversal_absolute_ads_and_device_paths() {
    let f = setup();
    f.call("workspace:open", Value::Null).await;
    for path in ["../x", "C:/Windows/win.ini", "\\\\srv\\share", "a.txt:stream", "nul", "con.txt"] {
        for c in ["workspace:list", "workspace:read", "workspace:readBinary", "workspace:reveal", "workspace:mkdir", "workspace:delete"] {
            assert_eq!(code(&f.call(c, json!({ "path": path })).await), "PATH_REJECTED", "{c} {path}");
        }
        assert_eq!(code(&f.call("workspace:write", json!({ "path": path, "content": "x", "expectedHash": null })).await), "PATH_REJECTED");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn files_and_search_skip_node_modules_git_and_binaries() {
    let f = setup();
    for d in ["src", "node_modules", ".git"] {
        fs::create_dir(f.dir.join(d)).unwrap();
    }
    f.put("src/a.ts", "const Needle = 1;\nother\n");
    f.put("b.txt", "a needle here");
    f.put("node_modules/x.js", "needle");
    f.put(".git/c", "needle");
    f.put("bin.dat", [0u8, 1, 2, 110, 101, 101, 100, 108, 101]);
    assert_eq!(code(&f.call("workspace:files", Value::Null).await), "NO_WORKSPACE");
    f.call("workspace:open", Value::Null).await;
    let v = f.call("workspace:files", Value::Null).await;
    let mut files: Vec<String> = serde_json::from_value(v["data"]["files"].clone()).unwrap();
    files.sort();
    assert_eq!(files, vec!["b.txt", "bin.dat", "src/a.ts"]);
    let ci = f.call("workspace:search", json!({ "query": "needle" })).await;
    assert_eq!(ci["data"]["matches"], json!([{ "path": "b.txt", "line": 1, "text": "a needle here" }, { "path": "src/a.ts", "line": 1, "text": "const Needle = 1;" }]));
    let cs = f.call("workspace:search", json!({ "query": "needle", "caseSensitive": true })).await;
    assert_eq!(cs["data"]["matches"].as_array().unwrap().len(), 1);
    assert_eq!(cs["data"]["matches"][0]["path"], "b.txt");
    assert_eq!(f.call("workspace:search", json!({ "query": "" })).await["ok"], false);
    f.s.set_safe_mode(true);
    assert_eq!(f.call("workspace:files", Value::Null).await["ok"], true);
}

#[tokio::test(flavor = "multi_thread")]
async fn safe_mode_blocks_saving_but_allows_reading() {
    let f = setup();
    f.put("a.txt", "x");
    f.call("workspace:open", Value::Null).await;
    f.s.set_safe_mode(true);
    assert_eq!(f.call("workspace:read", json!({ "path": "a.txt" })).await["ok"], true);
    assert_eq!(code(&f.call("workspace:write", json!({ "path": "a.txt", "content": "y", "expectedHash": null })).await), "SAFE_MODE");
}

#[tokio::test(flavor = "multi_thread")]
async fn close_forgets_folder_and_projects_are_separate() {
    let f = setup();
    f.put("a.txt", "a");
    f.call("workspace:open", Value::Null).await;
    assert_eq!(f.call("workspace:current", json!({ "projectId": "other" })).await["data"], Value::Null);
    orbyte_workspace::close(&f.s, "default");
    assert_eq!(f.call("workspace:current", Value::Null).await["data"], Value::Null);
    assert_eq!(code(&f.call("workspace:read", json!({ "path": "a.txt" })).await), "NO_WORKSPACE");
    f.call("workspace:open", Value::Null).await;
    assert_eq!(f.call("workspace:read", json!({ "path": "a.txt" })).await["ok"], true);
}

#[tokio::test(flavor = "multi_thread")]
async fn watcher_emits_workspace_changed_with_project_id() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = dunce::canonicalize(tmp.path()).unwrap();
    let rec = Arc::new(RecordingEmitter::default());
    let s = Services::new(rec.clone(), Arc::new(orbyte_core::MemorySettings::default()), Arc::new(orbyte_core::MemorySecrets::default()), dir.clone(), dir.clone());
    s.set_shell(Arc::new(Picker(Some(dir.clone()))));
    let mut r = Router::new();
    orbyte_workspace::register(&mut r);
    r.dispatch(&s, "workspace:open", true, json!({ "projectId": "p1" })).await;
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    let w = r.dispatch(&s, "workspace:write", true, json!({ "projectId": "p1", "path": "new.txt", "content": "x", "expectedHash": null })).await;
    assert_eq!(w["ok"], true);
    tokio::time::sleep(std::time::Duration::from_millis(900)).await;
    let ev = rec.events.lock().clone();
    let changed: Vec<&Value> = ev.iter().filter(|(n, _)| n == "workspace:changed").map(|(_, v)| v).collect();
    assert!(!changed.is_empty(), "no workspace:changed event");
    assert_eq!(changed[0]["projectId"], "p1");
    assert!(changed[0]["at"].as_u64().unwrap() > 0);
    orbyte_workspace::close(&s, "p1");
}

#[tokio::test(flavor = "multi_thread")]
async fn registers_every_workspace_and_terminal_channel_with_contract_perm() {
    let mut r = Router::new();
    orbyte_workspace::register(&mut r);
    let contract: Value = serde_json::from_str(orbyte_core::CONTRACT_JSON).unwrap();
    let mut n = 0;
    for ch in contract["channels"].as_array().unwrap() {
        let name = ch["name"].as_str().unwrap();
        if name.starts_with("workspace:") || name.starts_with("terminal:") {
            assert!(r.has(name), "{name} missing");
            n += 1;
        }
    }
    assert_eq!(n, r.channels().count());
    // Write channels are refused in safe mode; read ones are not (perm check).
    let s = Services::for_tests();
    s.set_safe_mode(true);
    for ch in contract["channels"].as_array().unwrap() {
        let name = ch["name"].as_str().unwrap();
        if !r.has(name) {
            continue;
        }
        let v = r.dispatch(&s, name, true, json!({ "__probe": 1 })).await;
        let refused = code(&v) == "SAFE_MODE";
        assert_eq!(refused, ch["perm"] == "write", "{name}: {v}");
    }
}
