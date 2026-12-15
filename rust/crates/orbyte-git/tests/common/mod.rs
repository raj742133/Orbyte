#![allow(dead_code)]
//! Test helpers: throwaway git repos and a fake HTTP server. No network.
use orbyte_git::http::{Http, HttpRequest, HttpResponse};
use parking_lot::Mutex;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;

pub fn git_bin() -> PathBuf {
    orbyte_git::git::git_path().expect("git on PATH")
}

/// Runs git with a fixed identity; panics on failure.
pub fn g(cwd: &Path, args: &[&str]) -> String {
    let out = try_g(cwd, args);
    assert!(out.0, "git {args:?} failed: {}", out.2);
    out.1
}

pub fn try_g(cwd: &Path, args: &[&str]) -> (bool, String, String) {
    let mut c = Command::new(git_bin());
    c.arg("-C").arg(cwd).args(["-c", "user.name=T", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"]).args(args);
    c.env("GIT_TERMINAL_PROMPT", "0");
    let o = c.output().expect("run git");
    (o.status.success(), String::from_utf8_lossy(&o.stdout).into_owned(), String::from_utf8_lossy(&o.stderr).into_owned())
}

pub fn init(dir: &Path) {
    let o = Command::new(git_bin()).args(["init", "-q", "-b", "main"]).arg(dir).output().unwrap();
    assert!(o.status.success());
    g(dir, &["config", "core.autocrlf", "false"]);
}

pub fn init_bare(dir: &Path) {
    let o = Command::new(git_bin()).args(["init", "-q", "--bare", "-b", "main"]).arg(dir).output().unwrap();
    assert!(o.status.success());
}

pub fn commit_file(repo: &Path, name: &str, body: &str, msg: &str) {
    std::fs::write(repo.join(name), body).unwrap();
    g(repo, &["add", "."]);
    g(repo, &["commit", "-q", "-m", msg]);
}

pub fn temp() -> tempfile::TempDir {
    tempfile::Builder::new().prefix("orbyte-git-test-").tempdir().unwrap()
}

// ---------------------------------------------------------------- fake HTTP

pub type Handler = Box<dyn Fn(&HttpRequest, usize) -> Result<HttpResponse, String> + Send + Sync>;

pub struct FakeHttp {
    pub calls: Mutex<Vec<HttpRequest>>,
    pub handler: Mutex<Handler>,
}

impl FakeHttp {
    pub fn new(h: impl Fn(&HttpRequest, usize) -> Result<HttpResponse, String> + Send + Sync + 'static) -> Arc<Self> {
        Arc::new(Self { calls: Mutex::new(vec![]), handler: Mutex::new(Box::new(h)) })
    }
    pub fn set(&self, h: impl Fn(&HttpRequest, usize) -> Result<HttpResponse, String> + Send + Sync + 'static) {
        *self.handler.lock() = Box::new(h);
    }
    pub fn urls(&self) -> Vec<String> {
        self.calls.lock().iter().map(|c| format!("{} {}", c.method, c.url)).collect()
    }
}

#[async_trait::async_trait]
impl Http for FakeHttp {
    async fn send(&self, req: HttpRequest) -> Result<HttpResponse, String> {
        let n = {
            let mut c = self.calls.lock();
            c.push(req.clone());
            c.len()
        };
        let mut r = (self.handler.lock())(&req, n)?;
        if r.body.len() > req.max_bytes {
            r.too_large = true;
            r.body.clear();
        }
        Ok(r)
    }
}

pub fn reply(status: u16, body: Value) -> Result<HttpResponse, String> {
    Ok(HttpResponse { status, headers: vec![], body: body.to_string(), too_large: false })
}

pub fn reply_raw(status: u16, body: &str, headers: &[(&str, &str)]) -> Result<HttpResponse, String> {
    Ok(HttpResponse { status, headers: headers.iter().map(|(k, v)| (k.to_ascii_lowercase(), v.to_string())).collect(), body: body.to_string(), too_large: false })
}

pub fn body_json(r: &HttpRequest) -> Value {
    r.body.as_deref().map(|b| serde_json::from_str(b).unwrap()).unwrap_or(Value::Null)
}

// ---------------------------------------------------------------- fake shell

pub struct FakeShell {
    pub yes: bool,
    pub opened: Mutex<Vec<String>>,
    pub asked: Mutex<Vec<Value>>,
    pub trashed: Mutex<Vec<PathBuf>>,
    pub pick: Option<PathBuf>,
}

impl FakeShell {
    pub fn new(yes: bool) -> Arc<Self> {
        Arc::new(Self { yes, opened: Mutex::new(vec![]), asked: Mutex::new(vec![]), trashed: Mutex::new(vec![]), pick: None })
    }
}

#[async_trait::async_trait]
impl orbyte_core::Shell for FakeShell {
    async fn pick_folder(&self) -> Option<PathBuf> {
        self.pick.clone()
    }
    fn open_external(&self, url: &str) -> Result<(), orbyte_core::AppError> {
        self.opened.lock().push(url.to_string());
        Ok(())
    }
    fn reveal(&self, _path: &Path) -> Result<(), orbyte_core::AppError> {
        Ok(())
    }
    fn window(&self, action: &str, arg: Value) -> Result<Value, orbyte_core::AppError> {
        match action {
            "confirm" => {
                self.asked.lock().push(arg);
                Ok(Value::Bool(self.yes))
            }
            "trash" => {
                let p = PathBuf::from(arg["path"].as_str().unwrap());
                std::fs::remove_file(&p).ok();
                self.trashed.lock().push(p);
                Ok(Value::Bool(true))
            }
            _ => Ok(Value::Null),
        }
    }
}
