// Ports tests/integration/pty.test.ts: terminal sessions run in the workspace, output is redacted (also across
// chunks), session caps, and kill leaves no process behind.
use orbyte_core::{RecordingEmitter, Router, Services};
use orbyte_workspace::proctree;
use orbyte_workspace::pty::{self, PtyControl, PtyEvent, PtySpawner, Spawned, MAX_TOTAL_TERMINALS};
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc::{unbounded_channel, UnboundedSender};

const SECRET: &str = "sk-test-terminal-SECRET-0123456789abcdef";

struct Fx {
    _tmp: tempfile::TempDir,
    dir: PathBuf,
    s: Arc<Services>,
    rec: Arc<RecordingEmitter>,
    r: Router,
}

fn setup(open: bool) -> Fx {
    orbyte_core::redact::REDACTOR.register(SECRET);
    let tmp = tempfile::Builder::new().prefix("orbyte-pty-").tempdir().unwrap();
    let dir = dunce::canonicalize(tmp.path()).unwrap();
    let rec = Arc::new(RecordingEmitter::default());
    let s = Services::new(rec.clone(), Arc::new(orbyte_core::MemorySettings::default()), Arc::new(orbyte_core::MemorySecrets::default()), dir.clone(), dir.clone());
    if open {
        s.set_root("default", Some(dir.clone()));
    }
    let mut r = Router::new();
    orbyte_workspace::register(&mut r);
    Fx { _tmp: tmp, dir, s, rec, r }
}

impl Fx {
    async fn call(&self, c: &str, p: Value) -> Value {
        self.r.dispatch(&self.s, c, true, p).await
    }
    fn out(&self) -> String {
        self.rec.events.lock().iter().filter(|(n, _)| n == "terminal:data").map(|(_, v)| v["data"].as_str().unwrap().to_string()).collect()
    }
    /// ConPTY asks for the cursor position (ESC[6n) at start and waits; xterm.js answers in the app, the test does here.
    async fn answer_dsr(&self, id: u64) {
        let end = std::time::Instant::now() + Duration::from_secs(10);
        while !self.out().contains("\x1b[6n") && std::time::Instant::now() < end {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        self.call("terminal:write", json!({ "id": id, "data": "\x1b[1;1R" })).await;
    }
    fn exits(&self) -> Vec<Value> {
        self.rec.events.lock().iter().filter(|(n, _)| n == "terminal:exit").map(|(_, v)| v.clone()).collect()
    }
    async fn wait_for(&self, pred: impl Fn(&str) -> bool, ms: u64) {
        let end = std::time::Instant::now() + Duration::from_millis(ms);
        while !pred(&self.out()) {
            assert!(std::time::Instant::now() < end, "timeout; got: {}", self.out());
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
}

/// A fake pty: the test pushes output and exit through the sender.
#[derive(Default)]
struct Fake {
    senders: Mutex<Vec<UnboundedSender<PtyEvent>>>,
    spawned: Mutex<Vec<(PathBuf, Vec<String>, PathBuf, Vec<(String, String)>)>>,
}
struct FakeCtl;
impl PtyControl for FakeCtl {
    fn write(&mut self, _: &[u8]) {}
    fn resize(&mut self, _: u16, _: u16) {}
    fn kill(&mut self) {}
    fn close(&mut self) -> bool {
        false
    }
}
impl PtySpawner for Fake {
    fn spawn(&self, file: &Path, args: &[&str], _c: u16, _r: u16, cwd: &Path, env: &[(String, String)]) -> std::io::Result<Spawned> {
        let (tx, rx) = unbounded_channel();
        self.senders.lock().push(tx);
        self.spawned.lock().push((file.to_path_buf(), args.iter().map(|s| s.to_string()).collect(), cwd.to_path_buf(), env.to_vec()));
        Ok(Spawned { pid: 0, events: rx, control: Box::new(FakeCtl) })
    }
}
impl Fake {
    fn emit(&self, s: &str) {
        self.senders.lock().last().unwrap().send(PtyEvent::Data(s.to_string())).unwrap();
    }
    fn exit(&self) {
        self.senders.lock().last().unwrap().send(PtyEvent::Exit(Some(0))).unwrap();
    }
}

fn fake(f: &Fx) -> Arc<Fake> {
    let fk = Arc::new(Fake::default());
    pty::set_spawner(&f.s, fk.clone());
    fk
}

async fn settle() {
    tokio::time::sleep(Duration::from_millis(60)).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn refuses_without_folder_caps_sessions_and_validates() {
    let f = setup(false);
    let v = f.call("terminal:create", json!({ "cols": 80, "rows": 24 })).await;
    assert_eq!(v["code"], "NO_WORKSPACE");
    let f = setup(true);
    let fk = fake(&f);
    pty::set_extra_env(&f.s, Some(Arc::new(|| vec![("CLAUDE_CODE_SSE_PORT".into(), "1234".into())])));
    let mut ids = vec![];
    for _ in 0..MAX_TOTAL_TERMINALS {
        let v = f.call("terminal:create", json!({ "cols": 80, "rows": 24 })).await;
        assert_eq!(v["data"]["shell"], "powershell");
        ids.push(v["data"]["id"].as_u64().unwrap());
    }
    assert_eq!(ids, (1..=MAX_TOTAL_TERMINALS as u64).collect::<Vec<_>>(), "ids count up from 1");
    let v = f.call("terminal:create", json!({ "cols": 80, "rows": 24 })).await;
    assert_eq!(v["code"], "BUSY");
    // Another project is refused too (app-wide cap).
    f.s.set_root("p2", Some(f.dir.clone()));
    assert_eq!(f.call("terminal:create", json!({ "cols": 80, "rows": 24, "projectId": "p2" })).await["code"], "BUSY");
    // Another project cannot write to this project's terminal.
    assert_eq!(f.call("terminal:write", json!({ "id": 1, "data": "x", "projectId": "p2" })).await["code"], "NOT_FOUND");
    assert_eq!(f.call("terminal:write", json!({ "id": 999, "data": "x" })).await["code"], "NOT_FOUND");
    assert_eq!(f.call("terminal:write", json!({ "id": 1, "data": "x" })).await, json!({ "ok": true, "data": null }));
    assert_eq!(f.call("terminal:resize", json!({ "id": 1, "cols": 100, "rows": 20 })).await, json!({ "ok": true, "data": null }));
    assert_eq!(f.call("terminal:create", json!({ "cols": 1, "rows": 24 })).await["code"], "VALIDATION");
    assert_eq!(f.call("terminal:resize", json!({ "id": 0, "cols": 80, "rows": 24 })).await["code"], "VALIDATION");
    assert_eq!(f.call("terminal:write", json!({ "id": 1, "data": "x".repeat(64 * 1024 + 1) })).await["code"], "VALIDATION");
    let (file, args, cwd, env) = fk.spawned.lock()[0].clone();
    assert!(file.to_string_lossy().to_lowercase().ends_with("powershell.exe") || !cfg!(windows));
    assert_eq!(args, vec!["-NoLogo"]);
    assert_eq!(cwd, f.dir);
    assert!(env.iter().any(|(k, v)| k == "TERM_PROGRAM" && v == "Orbyte"));
    assert!(env.iter().any(|(k, v)| k == "CLAUDE_CODE_SSE_PORT" && v == "1234"));
    assert!(!env.iter().any(|(k, _)| k.to_uppercase().starts_with("ORBYTE_")));
    // kill of a fake session: reported once, and the session is gone.
    let k = f.call("terminal:kill", json!({ "id": 1 })).await;
    assert_eq!(k["data"]["killed"], true);
    assert_eq!(f.call("terminal:kill", json!({ "id": 1 })).await["data"], json!({ "killed": false, "survivors": 0 }));
    assert_eq!(f.exits().iter().filter(|e| e["id"] == 1).count(), 1);
    assert_eq!(pty::count(&f.s, "default"), MAX_TOTAL_TERMINALS - 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn redacts_a_secret_split_across_two_chunks() {
    let f = setup(true);
    let fk = fake(&f);
    f.call("terminal:create", json!({ "cols": 80, "rows": 24 })).await;
    for (a, b) in [(&SECRET[..9], &SECRET[9..]), ("token ghp_abcdefghij", "klmnopqrstuvwxyz0123456789 done")] {
        fk.emit(&format!("before {a}"));
        tokio::time::sleep(Duration::from_millis(20)).await; // past the 16 ms batch, inside the 30 ms hold
        fk.emit(&format!("{b} after\r\n"));
    }
    fk.emit("tail ghp_"); // a held tail is released when the shell exits
    fk.exit();
    settle().await;
    let out = f.out();
    assert!(!out.contains("sk-test-terminal-SECRET"), "{out}");
    assert!(!out.contains("ghp_abcdefghij"), "{out}");
    assert_eq!(out.matches("[REDACTED]").count(), 2, "{out}");
    assert!(out.contains("before "));
    assert!(out.contains(" done after"));
    assert!(out.ends_with("tail ghp_"), "{out}");
    assert_eq!(f.exits(), vec![json!({ "id": 1, "exitCode": 0 })]);
    assert_eq!(pty::count(&f.s, "default"), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn redacts_registered_secret_whose_halves_arrive_far_apart() {
    let f = setup(true);
    let fk = fake(&f);
    f.call("terminal:create", json!({ "cols": 80, "rows": 24 })).await;
    fk.emit(&format!("key={}", &SECRET[..12]));
    tokio::time::sleep(Duration::from_millis(250)).await; // well past FLUSH_MS and HOLD_MS
    assert!(!f.out().contains(&SECRET[..12]));
    fk.emit(&format!("{}\n", &SECRET[12..]));
    fk.exit();
    settle().await;
    assert!(!f.out().contains("sk-test-terminal"));
    assert!(f.out().contains("key=[REDACTED]"), "{}", f.out());
}

#[tokio::test(flavor = "multi_thread")]
async fn releases_held_prefix_on_exit() {
    let f = setup(true);
    let fk = fake(&f);
    f.call("terminal:create", json!({ "cols": 80, "rows": 24 })).await;
    fk.emit("ok sk-test-term");
    tokio::time::sleep(Duration::from_millis(100)).await;
    fk.exit();
    settle().await;
    assert_eq!(f.out(), "ok sk-test-term");
}

#[cfg(windows)]
#[tokio::test(flavor = "multi_thread")]
async fn runs_powershell_in_the_workspace_and_redacts() {
    let f = setup(true);
    let v = f.call("terminal:create", json!({ "cols": 120, "rows": 30 })).await;
    let id = v["data"]["id"].as_u64().unwrap();
    f.answer_dsr(id).await;
    f.call("terminal:write", json!({ "id": id, "data": "Write-Output (\"ORB\" + \"YTE_OK:\" + (Get-Location).Path)\r" })).await;
    f.wait_for(|o| o.contains("ORBYTE_OK:"), 20000).await;
    let flat: String = f.out().replace(['\r', '\n'], "");
    assert!(flat.contains(&*f.dir.to_string_lossy()), "{}", f.out());
    f.call("terminal:write", json!({ "id": id, "data": "Write-Output (\"sk-test-terminal-\" + \"SECRET-0123456789abcdef\")\r" })).await;
    f.wait_for(|o| o.contains("[REDACTED]"), 20000).await;
    assert!(!f.out().contains(SECRET));
    assert_eq!(f.call("terminal:resize", json!({ "id": id, "cols": 100, "rows": 20 })).await["ok"], true);
    let k = f.call("terminal:kill", json!({ "id": id })).await;
    assert_eq!(k["data"]["killed"], true);
}

#[cfg(windows)]
#[tokio::test(flavor = "multi_thread")]
async fn kill_removes_the_shell_and_its_children() {
    let f = setup(true);
    let v = f.call("terminal:create", json!({ "cols": 80, "rows": 24 })).await;
    let (id, pid) = (v["data"]["id"].as_u64().unwrap(), v["data"]["pid"].as_u64().unwrap() as u32);
    f.answer_dsr(id).await;
    f.call("terminal:write", json!({ "id": id, "data": "ping -n 60 127.0.0.1\r" })).await;
    let mut tree = vec![];
    let end = std::time::Instant::now() + Duration::from_secs(15);
    while std::time::Instant::now() < end {
        tree = proctree::descendants(pid, &proctree::process_table());
        if !tree.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    assert!(!tree.is_empty(), "ping never started");
    let k = f.call("terminal:kill", json!({ "id": id })).await;
    assert_eq!(k["data"], json!({ "killed": true, "survivors": 0 }));
    let alive: Vec<u32> = std::iter::once(pid).chain(tree).filter(|&p| proctree::is_alive(p)).collect();
    assert!(alive.is_empty(), "still alive: {alive:?}");
    assert_eq!(pty::count(&f.s, "default"), 0);
    assert_eq!(f.call("terminal:kill", json!({ "id": id })).await["data"], json!({ "killed": false, "survivors": 0 }));
    assert_eq!(f.exits().len(), 1);
}

#[cfg(windows)]
#[tokio::test(flavor = "multi_thread")]
async fn reports_exit_when_the_shell_ends_on_its_own() {
    let f = setup(true);
    let v = f.call("terminal:create", json!({ "cols": 80, "rows": 24 })).await;
    let id = v["data"]["id"].as_u64().unwrap();
    f.answer_dsr(id).await;
    f.call("terminal:write", json!({ "id": id, "data": "exit 3\r" })).await;
    let end = std::time::Instant::now() + Duration::from_secs(15);
    while f.exits().is_empty() && std::time::Instant::now() < end {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(f.exits(), vec![json!({ "id": id, "exitCode": 3 })]);
    assert_eq!(pty::count(&f.s, "default"), 0);
}
