//! Docker extension: list containers and images, and start/stop/restart/logs/rm/rmi by id, via the docker CLI.
use once_cell::sync::Lazy;
use orbyte_core::process::{run, which, RunOpts};
use orbyte_core::Ctx;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

static DOCKER_ID: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9_.:/@-]{0,200}$").unwrap());

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct DockerItem {
    pub id: String,
    pub name: String,
    pub image: String,
    pub state: String,
    pub status: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DockerAction {
    Start,
    Stop,
    Restart,
    Logs,
    Rm,
    Rmi,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DockerActRequest {
    pub action: DockerAction,
    pub id: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct DockerList {
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub containers: Vec<DockerItem>,
    pub images: Vec<DockerItem>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct DockerActResult {
    pub ok: bool,
    pub output: String,
}

#[derive(Debug, Clone, Copy)]
pub enum Kind {
    Containers,
    Images,
}

/// `docker ... --format '{{json .}}'` output, one JSON object per line. Pure.
pub fn parse_docker_lines(out: &str, kind: Kind) -> Vec<DockerItem> {
    let s = |o: &serde_json::Map<String, Value>, k: &str| -> String {
        match o.get(k) {
            None | Some(Value::Null) => String::new(),
            Some(Value::String(x)) => x.clone(),
            Some(v) => v.to_string(),
        }
    };
    out.split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .filter_map(|v| v.as_object().cloned())
        .map(|o| match kind {
            Kind::Containers => DockerItem { id: s(&o, "ID"), name: s(&o, "Names"), image: s(&o, "Image"), state: s(&o, "State"), status: s(&o, "Status") },
            Kind::Images => DockerItem { id: s(&o, "ID"), name: format!("{}:{}", s(&o, "Repository"), s(&o, "Tag")), image: s(&o, "Repository"), state: String::new(), status: s(&o, "Size") },
        })
        .filter(|x| DOCKER_ID.is_match(&x.id))
        .take(500)
        .collect()
}

pub struct Docker {
    docker: Option<PathBuf>,
}

/// One per app, like `createDocker()` in index.ts (docker is looked up on PATH once).
pub fn shared(ctx: &Ctx) -> Arc<Docker> {
    ctx.services.singleton("tools:docker", || Docker::new(which("docker")))
}

impl Docker {
    pub fn new(docker: Option<PathBuf>) -> Self {
        Self { docker }
    }

    async fn exec(&self, args: &[&str], timeout: Duration) -> (Option<i32>, String, String) {
        let Some(d) = &self.docker else { return (None, String::new(), String::new()) };
        let opts = RunOpts { env_remove: crate::env_not_allowed(), timeout, max_output: 4 * 1024 * 1024, ..Default::default() };
        match run(&d.to_string_lossy(), args, &opts, None).await {
            Ok(o) => (o.code, o.stdout, o.stderr),
            Err(e) => (None, String::new(), e.to_string()),
        }
    }

    pub async fn list(&self) -> DockerList {
        if self.docker.is_none() {
            return DockerList { available: false, error: None, containers: vec![], images: vec![] };
        }
        let t = Duration::from_secs(20);
        let ((cc, cout, cerr), (_, iout, _)) = tokio::join!(self.exec(&["ps", "-a", "--no-trunc", "--format", "{{json .}}"], t), self.exec(&["images", "--format", "{{json .}}"], t));
        if cc != Some(0) {
            return DockerList { available: true, error: Some(crate::first_line(&cerr, "Docker is not running.", 300)), containers: vec![], images: vec![] };
        }
        DockerList { available: true, error: None, containers: parse_docker_lines(&cout, Kind::Containers), images: parse_docker_lines(&iout, Kind::Images) }
    }

    pub async fn act(&self, action: DockerAction, id: &str) -> DockerActResult {
        if self.docker.is_none() {
            return DockerActResult { ok: false, output: "Docker was not found on PATH.".into() };
        }
        if !DOCKER_ID.is_match(id) {
            return DockerActResult { ok: false, output: "Invalid container or image id.".into() };
        }
        let args: Vec<&str> = match action {
            DockerAction::Logs => vec!["logs", "--tail", "500", "--", id],
            DockerAction::Rm => vec!["rm", "--", id],
            DockerAction::Rmi => vec!["rmi", "--", id],
            DockerAction::Start => vec!["start", "--", id],
            DockerAction::Stop => vec!["stop", "--", id],
            DockerAction::Restart => vec!["restart", "--", id],
        };
        let (code, out, err) = self.exec(&args, Duration::from_secs(60)).await;
        let all = format!("{out}{err}");
        let n = all.chars().count();
        DockerActResult { ok: code == Some(0), output: if n > 200_000 { all.chars().skip(n - 200_000).collect() } else { all } }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_docker_ps_and_images_json_lines_and_drops_bad_ids() {
        let ps = "{\"ID\":\"abc123\",\"Names\":\"web\",\"Image\":\"nginx\",\"State\":\"running\",\"Status\":\"Up 2 hours\"}\r\n{\"ID\":\"; rm -rf /\",\"Names\":\"x\"}\nnot json";
        assert_eq!(parse_docker_lines(ps, Kind::Containers), vec![DockerItem { id: "abc123".into(), name: "web".into(), image: "nginx".into(), state: "running".into(), status: "Up 2 hours".into() }]);
        let img = parse_docker_lines("{\"ID\":\"sha256:ff\",\"Repository\":\"node\",\"Tag\":\"20\",\"Size\":\"1GB\"}", Kind::Images);
        assert_eq!((img[0].name.as_str(), img[0].status.as_str()), ("node:20", "1GB"));
    }

    #[tokio::test]
    async fn not_available_without_docker() {
        let d = Docker::new(None);
        assert_eq!(d.list().await, DockerList { available: false, error: None, containers: vec![], images: vec![] });
        assert_eq!(d.act(DockerAction::Start, "abc").await, DockerActResult { ok: false, output: "Docker was not found on PATH.".into() });
        let j = serde_json::to_value(d.list().await).unwrap();
        assert_eq!(j, serde_json::json!({ "available": false, "containers": [], "images": [] }));
    }

    #[tokio::test]
    async fn rejects_bad_ids_before_running_anything() {
        let d = Docker::new(Some(PathBuf::from("docker-that-does-not-exist")));
        assert_eq!(d.act(DockerAction::Rm, "; rm -rf /").await.output, "Invalid container or image id.");
        assert_eq!(d.act(DockerAction::Rm, "-rf").await.output, "Invalid container or image id.");
    }

    #[tokio::test]
    async fn handlers_validate_action() {
        let mut r = orbyte_core::Router::new();
        crate::register(&mut r);
        let s = orbyte_core::Services::for_tests();
        let v = r.dispatch(&s, "tools:dockerAct", true, serde_json::json!({ "action": "exec", "id": "a" })).await;
        assert_eq!(v["code"], "VALIDATION");
    }

    #[tokio::test]
    #[ignore = "needs the docker CLI and a running Docker engine (not installed here)"]
    async fn lists_with_real_docker() {
        let d = Docker::new(which("docker"));
        let l = d.list().await;
        assert!(l.available);
        assert!(l.error.is_none(), "{:?}", l.error);
    }
}
