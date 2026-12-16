//! Integrated terminal: ConPTY-backed PowerShell sessions owned by the backend (R6, R7); twin of `src/main/pty.ts`
//! with `portable-pty` in place of node-pty. Output is redacted before it leaves and coalesced into ~16 ms batches.
//! A tail that may be the start of a secret is held back (Redactor::holdback) until more output arrives or HOLD_MS
//! of quiet passes; a prefix of a registered secret is kept until more output or exit.
use crate::proctree;
use futures::future::{BoxFuture, FutureExt, Shared};
use once_cell::sync::Lazy;
use orbyte_core::redact::REDACTOR;
use orbyte_core::{AppError, AppResult, Ctx, ErrorCode, Perm, Router, Services};
use parking_lot::{Mutex, RwLock};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver};
use tokio::time::Instant;

/// Per project.
pub const MAX_TERMINALS: usize = 8;
/// App-wide cap across projects (`MAX_TOTAL_TERMINALS` in index.ts).
pub const MAX_TOTAL_TERMINALS: usize = 6;
pub const MAX_TERMINAL_INPUT: usize = 64 * 1024;
const FLUSH_MS: u64 = 16;
/// How long a held-back tail waits for the rest of a possible secret before it is released.
const HOLD_MS: u64 = 30;
const KILL_GRACE_MS: u64 = 3000;
/// A batch never exceeds this; a flood is split rather than buffered without bound.
const MAX_BATCH: usize = 256 * 1024;
/// After the shell exits, how long to wait for the last output before closing the session.
const DRAIN_MS: u64 = 1000;

// ---- the pty abstraction (real ConPTY, or a fake in tests) -------------------------------------------------------

#[derive(Debug)]
pub enum PtyEvent {
    Data(String),
    /// The shell ended; `None` when the code is unknown.
    Exit(Option<i64>),
    /// The output stream ended.
    Eof,
}

pub trait PtyControl: Send {
    fn write(&mut self, data: &[u8]);
    fn resize(&mut self, cols: u16, rows: u16);
    fn kill(&mut self);
    /// Releases the pseudo console. Returns true when an `Eof` event will follow (so the last output is drained).
    fn close(&mut self) -> bool;
}

pub struct Spawned {
    pub pid: u32,
    pub events: UnboundedReceiver<PtyEvent>,
    pub control: Box<dyn PtyControl>,
}

pub trait PtySpawner: Send + Sync {
    fn spawn(&self, file: &Path, args: &[&str], cols: u16, rows: u16, cwd: &Path, env: &[(String, String)]) -> std::io::Result<Spawned>;
}

/// The real spawner: portable-pty (ConPTY on Windows).
pub struct NativePty;

struct NativeControl {
    master: Option<Box<dyn portable_pty::MasterPty + Send>>,
    writer: Option<std::sync::mpsc::Sender<Vec<u8>>>,
    killer: Box<dyn portable_pty::ChildKiller + Send + Sync>,
}

impl PtyControl for NativeControl {
    fn write(&mut self, data: &[u8]) {
        if let Some(w) = &self.writer {
            let _ = w.send(data.to_vec());
        }
    }
    fn resize(&mut self, cols: u16, rows: u16) {
        if let Some(m) = &self.master {
            let _ = m.resize(portable_pty::PtySize { rows, cols, pixel_width: 0, pixel_height: 0 });
        }
    }
    fn kill(&mut self) {
        let _ = self.killer.kill();
    }
    fn close(&mut self) -> bool {
        self.writer = None;
        self.master.take().is_some()
    }
}

/// Streaming UTF-8 decode: complete characters out, an incomplete tail kept, invalid bytes as U+FFFD.
fn decode_chunk(pending: &mut Vec<u8>, bytes: &[u8]) -> String {
    pending.extend_from_slice(bytes);
    let mut out = String::new();
    loop {
        match std::str::from_utf8(pending) {
            Ok(s) => {
                out.push_str(s);
                pending.clear();
                return out;
            }
            Err(e) => {
                let good = e.valid_up_to();
                out.push_str(std::str::from_utf8(&pending[..good]).unwrap());
                match e.error_len() {
                    Some(n) => {
                        out.push('\u{fffd}');
                        pending.drain(..good + n);
                    }
                    None => {
                        pending.drain(..good);
                        return out;
                    }
                }
            }
        }
    }
}

impl PtySpawner for NativePty {
    fn spawn(&self, file: &Path, args: &[&str], cols: u16, rows: u16, cwd: &Path, env: &[(String, String)]) -> std::io::Result<Spawned> {
        let sys = portable_pty::native_pty_system();
        let pair = sys.openpty(portable_pty::PtySize { rows, cols, pixel_width: 0, pixel_height: 0 }).map_err(|e| std::io::Error::other(e.to_string()))?;
        let mut cmd = portable_pty::CommandBuilder::new(file);
        cmd.args(args);
        cmd.cwd(cwd);
        cmd.env_clear();
        for (k, v) in env {
            cmd.env(k, v);
        }
        let mut child = pair.slave.spawn_command(cmd).map_err(|e| std::io::Error::other(e.to_string()))?;
        drop(pair.slave);
        let pid = child.process_id().unwrap_or(0);
        let mut reader = pair.master.try_clone_reader().map_err(|e| std::io::Error::other(e.to_string()))?;
        let mut writer = pair.master.take_writer().map_err(|e| std::io::Error::other(e.to_string()))?;
        let killer = child.clone_killer();
        let (tx, rx) = unbounded_channel();
        let tx2 = tx.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 16 * 1024];
            let mut pending = vec![];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let s = decode_chunk(&mut pending, &buf[..n]);
                        if !s.is_empty() && tx.send(PtyEvent::Data(s)).is_err() {
                            return;
                        }
                    }
                }
            }
            if !pending.is_empty() {
                let _ = tx.send(PtyEvent::Data(String::from_utf8_lossy(&pending).into_owned()));
            }
            let _ = tx.send(PtyEvent::Eof);
        });
        std::thread::spawn(move || {
            let code = child.wait().ok().map(|s| s.exit_code() as i64);
            let _ = tx2.send(PtyEvent::Exit(code));
        });
        let (wtx, wrx) = std::sync::mpsc::channel::<Vec<u8>>();
        std::thread::spawn(move || {
            for chunk in wrx {
                if writer.write_all(&chunk).and_then(|_| writer.flush()).is_err() {
                    break;
                }
            }
        });
        Ok(Spawned { pid, events: rx, control: Box::new(NativeControl { master: Some(pair.master), writer: Some(wtx), killer }) })
    }
}

// ---- environment ----------------------------------------------------------------------------------------------

static DROP_ENV: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^(ELECTRON_|ORBYTE_|NODE_OPTIONS$|VITE_|CLAUDE_CODE_SSE_PORT$)").unwrap());

fn set_env(env: &mut Vec<(String, String)>, k: &str, v: &str) {
    let same = |a: &str| if cfg!(windows) { a.eq_ignore_ascii_case(k) } else { a == k };
    match env.iter_mut().find(|(a, _)| same(a)) {
        Some(e) => e.1 = v.to_string(),
        None => env.push((k.to_string(), v.to_string())),
    }
}

/// The child gets the user's environment minus Electron/Orbyte control variables.
pub fn terminal_env(src: impl IntoIterator<Item = (String, String)>) -> Vec<(String, String)> {
    // CLAUDE_CODE_SSE_PORT inherited from the shell that started Orbyte would point `claude` at another IDE.
    let mut out: Vec<(String, String)> = src.into_iter().filter(|(k, _)| !DROP_ENV.is_match(k)).collect();
    set_env(&mut out, "TERM_PROGRAM", "Orbyte");
    out
}

fn process_env() -> Vec<(String, String)> {
    std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?))).collect()
}

pub fn powershell() -> PathBuf {
    if cfg!(windows) {
        PathBuf::from(std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into())).join("System32").join("WindowsPowerShell").join("v1.0").join("powershell.exe")
    } else {
        PathBuf::from("pwsh")
    }
}

// ---- manager -----------------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct TerminalInfo {
    pub id: u32,
    pub pid: u32,
    pub shell: String,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
pub struct KillResult {
    pub killed: bool,
    pub survivors: usize,
}

type ExtraEnv = Arc<dyn Fn() -> Vec<(String, String)> + Send + Sync>;

struct Session {
    project: String,
    pid: u32,
    control: Mutex<Option<Box<dyn PtyControl>>>,
    exited: AtomicBool,
    exit_sent: AtomicBool,
    done: tokio::sync::watch::Sender<bool>,
}

pub struct Terminals {
    sessions: Mutex<HashMap<u32, Arc<Session>>>,
    next_id: AtomicU32,
    spawner: RwLock<Arc<dyn PtySpawner>>,
    extra_env: RwLock<Option<ExtraEnv>>,
    kill_lock: tokio::sync::Mutex<()>,
    killing: Mutex<HashMap<u32, Shared<BoxFuture<'static, KillResult>>>>,
}

impl Default for Terminals {
    fn default() -> Self {
        Self {
            sessions: Mutex::new(HashMap::new()),
            next_id: AtomicU32::new(1),
            spawner: RwLock::new(Arc::new(NativePty)),
            extra_env: RwLock::new(None),
            kill_lock: tokio::sync::Mutex::new(()),
            killing: Mutex::new(HashMap::new()),
        }
    }
}

pub fn terminals(s: &Services) -> Arc<Terminals> {
    s.singleton("terminal:state", Terminals::default)
}

/// Replaces the pty backend (tests use a fake).
pub fn set_spawner(s: &Services, spawner: Arc<dyn PtySpawner>) {
    *terminals(s).spawner.write() = spawner;
}

/// Extra variables for each new shell (the Claude Code IDE bridge port), read at each create.
pub fn set_extra_env(s: &Services, f: Option<ExtraEnv>) {
    *terminals(s).extra_env.write() = f;
}

/// Open terminals of one project.
pub fn count(s: &Services, project_id: &str) -> usize {
    terminals(s).sessions.lock().values().filter(|x| x.project == project_id).count()
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Normal,
    Expire,
    All,
}

struct Batcher {
    id: u32,
    buf: String,
    deadline: Option<Instant>,
    holding: bool,
    services: Arc<Services>,
}

impl Batcher {
    /// 'All' emits everything (exit, kill). 'Normal' keeps back anything that may start a secret. 'Expire' (the
    /// hold timer) releases what may start a pattern-shaped token, but still keeps a prefix of a registered secret.
    fn flush(&mut self, mode: Mode) {
        self.deadline = None;
        self.holding = false;
        if self.buf.is_empty() {
            return;
        }
        let held = match mode {
            Mode::All => 0,
            Mode::Expire => REDACTOR.pinned(&self.buf),
            Mode::Normal => REDACTOR.holdback(&self.buf),
        };
        let mut cut = self.buf.len().saturating_sub(held);
        while !self.buf.is_char_boundary(cut) {
            cut -= 1;
        }
        let rest = self.buf.split_off(cut);
        let out = std::mem::replace(&mut self.buf, rest);
        if !out.is_empty() {
            self.services.emit("terminal:data", json!({ "id": self.id, "data": REDACTOR.redact(&out) }));
        }
        if !self.buf.is_empty() && mode == Mode::Normal {
            self.holding = true;
            self.deadline = Some(Instant::now() + Duration::from_millis(HOLD_MS));
        }
    }

    fn push(&mut self, chunk: &str) {
        self.buf.push_str(chunk);
        if self.buf.len() >= MAX_BATCH {
            self.flush(Mode::Normal);
        } else if self.deadline.is_none() || self.holding {
            self.holding = false;
            self.deadline = Some(Instant::now() + Duration::from_millis(FLUSH_MS));
        }
    }
}

async fn drive(id: u32, sess: Arc<Session>, mut rx: UnboundedReceiver<PtyEvent>, services: Arc<Services>) {
    let mut b = Batcher { id, buf: String::new(), deadline: None, holding: false, services: services.clone() };
    let mut eof = false;
    let code = loop {
        let ev = match b.deadline {
            Some(d) => tokio::select! {
                ev = rx.recv() => ev,
                _ = tokio::time::sleep_until(d) => {
                    let mode = if b.holding { Mode::Expire } else { Mode::Normal };
                    b.flush(mode);
                    continue;
                }
            },
            None => rx.recv().await,
        };
        match ev {
            Some(PtyEvent::Data(c)) => b.push(&c),
            Some(PtyEvent::Eof) => eof = true,
            Some(PtyEvent::Exit(code)) => break code,
            None => break None,
        }
    };
    sess.exited.store(true, Ordering::SeqCst);
    // Release the pseudo console so the last output drains, then end the session.
    let ctrl = sess.control.lock().take();
    if let Some(mut ctrl) = ctrl {
        let wait = tokio::task::spawn_blocking(move || ctrl.close()).await.unwrap_or(false);
        if wait && !eof {
            let end = Instant::now() + Duration::from_millis(DRAIN_MS);
            while let Ok(Some(ev)) = tokio::time::timeout_at(end, rx.recv()).await {
                match ev {
                    PtyEvent::Data(c) => b.buf.push_str(&c),
                    PtyEvent::Eof => break,
                    PtyEvent::Exit(_) => {}
                }
            }
        }
    }
    b.flush(Mode::All);
    let t = terminals(&services);
    {
        let mut m = t.sessions.lock();
        if m.get(&id).map(|x| Arc::ptr_eq(x, &sess)).unwrap_or(false) {
            m.remove(&id);
        }
    }
    if !sess.exit_sent.swap(true, Ordering::SeqCst) {
        services.emit("terminal:exit", json!({ "id": id, "exitCode": code }));
    }
    let _ = sess.done.send(true);
}

fn get(s: &Services, project_id: &str, id: u32) -> AppResult<Arc<Session>> {
    terminals(s)
        .sessions
        .lock()
        .get(&id)
        .filter(|x| x.project == project_id)
        .cloned()
        .ok_or_else(|| AppError::not_found("No such terminal"))
}

pub fn create(services: &Arc<Services>, project_id: &str, cols: u16, rows: u16) -> AppResult<TerminalInfo> {
    let cwd = services.root(project_id).ok_or_else(|| AppError::new(ErrorCode::NoWorkspace, "Open a folder before starting a terminal"))?;
    let t = terminals(services);
    if count(services, project_id) >= MAX_TERMINALS {
        return Err(AppError::busy(format!("At most {MAX_TERMINALS} terminals")));
    }
    if t.sessions.lock().len() >= MAX_TOTAL_TERMINALS {
        return Err(AppError::busy("Too many terminals are open across projects. Close one first."));
    }
    let mut env = terminal_env(process_env());
    if let Some(extra) = t.extra_env.read().clone() {
        for (k, v) in extra() {
            set_env(&mut env, &k, &v);
        }
    }
    let spawner = t.spawner.read().clone();
    let sp = spawner
        .spawn(&powershell(), &["-NoLogo"], cols, rows, &cwd, &env)
        .map_err(|_| AppError::new(ErrorCode::Internal, "The terminal could not be started"))?;
    // Ids are unique across projects because data events carry only the id.
    let id = t.next_id.fetch_add(1, Ordering::SeqCst);
    let (done, _) = tokio::sync::watch::channel(false);
    let sess = Arc::new(Session {
        project: project_id.to_string(),
        pid: sp.pid,
        control: Mutex::new(Some(sp.control)),
        exited: AtomicBool::new(false),
        exit_sent: AtomicBool::new(false),
        done,
    });
    t.sessions.lock().insert(id, sess.clone());
    tokio::spawn(drive(id, sess, sp.events, services.clone()));
    Ok(TerminalInfo { id, pid: sp.pid, shell: "powershell".into() })
}

pub fn write(s: &Services, project_id: &str, id: u32, data: &str) -> AppResult<()> {
    let sess = get(s, project_id, id)?;
    if !sess.exited.load(Ordering::SeqCst) {
        if let Some(c) = sess.control.lock().as_mut() {
            c.write(data.as_bytes());
        }
    }
    Ok(())
}

pub fn resize(s: &Services, project_id: &str, id: u32, cols: u16, rows: u16) -> AppResult<()> {
    let sess = get(s, project_id, id)?;
    if !sess.exited.load(Ordering::SeqCst) {
        if let Some(c) = sess.control.lock().as_mut() {
            c.resize(cols, rows);
        }
    }
    Ok(())
}

async fn kill_one(services: Arc<Services>, project_id: String, id: u32) -> KillResult {
    let Ok(sess) = get(&services, &project_id, id) else { return KillResult { killed: false, survivors: 0 } };
    // Snapshot first: once the shell dies its children re-parent and drop out of the tree.
    let pid = sess.pid;
    let snapshot = tokio::task::spawn_blocking(move || proctree::descendants(pid, &proctree::process_table())).await.unwrap_or_default();
    let mut done = sess.done.subscribe();
    if let Some(c) = sess.control.lock().as_mut() {
        c.kill();
    }
    let _ = tokio::time::timeout(Duration::from_millis(KILL_GRACE_MS), done.wait_for(|d| *d)).await;
    // The exit may go unreported after a forced kill; tell the renderer once.
    if !sess.exit_sent.swap(true, Ordering::SeqCst) {
        sess.exited.store(true, Ordering::SeqCst);
        services.emit("terminal:exit", json!({ "id": id, "exitCode": null }));
    }
    let survivors = if pid != 0 { proctree::kill_tree(pid, &snapshot).await } else { vec![] };
    {
        let t = terminals(&services);
        let mut m = t.sessions.lock();
        if m.get(&id).map(|x| Arc::ptr_eq(x, &sess)).unwrap_or(false) {
            m.remove(&id);
        }
    }
    KillResult { killed: true, survivors: survivors.len() }
}

/// A tab close and the pane's unmount both ask; share one kill, and run kills one at a time.
pub async fn kill(services: &Arc<Services>, project_id: &str, id: u32) -> KillResult {
    let t = terminals(services);
    let fut = {
        let mut k = t.killing.lock();
        if let Some(f) = k.get(&id) {
            f.clone()
        } else {
            let (s, p, t2) = (services.clone(), project_id.to_string(), t.clone());
            let f: BoxFuture<'static, KillResult> = async move {
                let r = {
                    let _g = t2.kill_lock.lock().await;
                    kill_one(s, p, id).await
                };
                t2.killing.lock().remove(&id);
                r
            }
            .boxed();
            let f = f.shared();
            k.insert(id, f.clone());
            f
        }
    };
    fut.await
}

/// Stops every terminal of a project (project shutdown).
pub async fn kill_all(services: &Arc<Services>, project_id: &str) {
    let ids: Vec<u32> = terminals(services).sessions.lock().iter().filter(|(_, s)| s.project == project_id).map(|(id, _)| *id).collect();
    futures::future::join_all(ids.into_iter().map(|id| kill(services, project_id, id))).await;
}

/// Stops every terminal of every project (app exit), so no shell outlives the app.
pub async fn kill_everything(services: &Arc<Services>) {
    let ids: Vec<(u32, String)> = terminals(services).sessions.lock().iter().map(|(id, s)| (*id, s.project.clone())).collect();
    futures::future::join_all(ids.into_iter().map(|(id, p)| async move { kill(services, &p, id).await })).await;
}

// ---- channels ----------------------------------------------------------------------------------------------------

fn check_id(id: u32) -> AppResult<()> {
    if id == 0 || id > 1_000_000 {
        return Err(AppError::validation("Invalid request at id: invalid terminal id"));
    }
    Ok(())
}
fn check_size(cols: u16, rows: u16) -> AppResult<()> {
    if !(2..=500).contains(&cols) || !(1..=300).contains(&rows) {
        return Err(AppError::validation("Invalid request: cols must be 2-500 and rows 1-300"));
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct CreateReq {
    cols: u16,
    rows: u16,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct WriteReq {
    id: u32,
    data: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ResizeReq {
    id: u32,
    cols: u16,
    rows: u16,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct IdReq {
    id: u32,
}

pub fn register(r: &mut Router) {
    r.add("terminal:create", Perm::Write, |ctx: Ctx, q: CreateReq| async move {
        check_size(q.cols, q.rows)?;
        create(&ctx.services, &ctx.project_id, q.cols, q.rows)
    });
    r.add("terminal:write", Perm::Write, |ctx: Ctx, q: WriteReq| async move {
        check_id(q.id)?;
        if crate::policy::js_len(&q.data) > MAX_TERMINAL_INPUT {
            return Err(AppError::validation("Invalid request at data: input too large"));
        }
        write(&ctx.services, &ctx.project_id, q.id, &q.data)
    });
    r.add("terminal:resize", Perm::Read, |ctx: Ctx, q: ResizeReq| async move {
        check_id(q.id)?;
        check_size(q.cols, q.rows)?;
        resize(&ctx.services, &ctx.project_id, q.id, q.cols, q.rows)
    });
    r.add("terminal:kill", Perm::Read, |ctx: Ctx, q: IdReq| async move {
        check_id(q.id)?;
        Ok(kill(&ctx.services, &ctx.project_id, q.id).await)
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn env_drops_control_variables() {
        let src = [("PATH", "C:\\bin"), ("ELECTRON_RUN_AS_NODE", "1"), ("ORBYTE_E2E_WORKSPACE", "x"), ("NODE_OPTIONS", "--inspect"), ("HOME", "h"), ("claude_code_sse_port", "1")];
        let env = terminal_env(src.iter().map(|(a, b)| (a.to_string(), b.to_string())));
        let keys: Vec<&str> = env.iter().map(|(k, _)| k.as_str()).collect();
        assert_eq!(keys, vec!["PATH", "HOME", "TERM_PROGRAM"]);
        assert_eq!(env[2].1, "Orbyte");
    }

    #[test]
    fn utf8_stream_decoding() {
        let mut p = vec![];
        let bytes = "aé€".as_bytes();
        let mut out = decode_chunk(&mut p, &bytes[..2]);
        out += &decode_chunk(&mut p, &bytes[2..4]);
        out += &decode_chunk(&mut p, &bytes[4..]);
        assert_eq!(out, "aé€");
        assert_eq!(decode_chunk(&mut p, &[0xff, b'x']), "\u{fffd}x");
    }
}
