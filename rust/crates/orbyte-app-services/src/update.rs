//! "Check for updates" (port of `update-check.ts`): one user-initiated, unauthenticated GET to this repository's
//! latest GitHub release. Checking downloads nothing. "Install update" (a separate click) downloads this platform's
//! installer from the same release, only from this repository's release-download URLs.
use crate::http::Http;
use serde::Serialize;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const UPDATE_REPO: &str = "raj742133/Orbyte";
pub const MAX_INSTALLER_BYTES: u64 = 400 * 1024 * 1024;
const HEADERS: &[(&str, &str)] = &[("accept", "application/vnd.github+json"), ("user-agent", "Orbyte-IDE")];

fn latest_url() -> String {
    format!("https://api.github.com/repos/{UPDATE_REPO}/releases/latest")
}

/// `process.platform` names.
pub fn platform() -> &'static str {
    match std::env::consts::OS {
        "windows" => "win32",
        "macos" => "darwin",
        other => other,
    }
}

/// -1, 0 or 1 comparing dotted versions ("v1.2.0" == "1.2"); pre-release tails are ignored.
pub fn compare_versions(a: &str, b: &str) -> i32 {
    fn parts(v: &str) -> Vec<i64> {
        let t = v.trim();
        let t = t.strip_prefix(['v', 'V']).unwrap_or(t);
        let core = t.split(['-', '+']).next().unwrap_or("");
        core.split('.')
            .map(|n| {
                let digits: String = n.trim_start().chars().take_while(|c| c.is_ascii_digit()).collect();
                digits.parse().unwrap_or(0)
            })
            .collect()
    }
    let (x, y) = (parts(a), parts(b));
    for i in 0..x.len().max(y.len()) {
        let d = x.get(i).copied().unwrap_or(0) - y.get(i).copied().unwrap_or(0);
        if d != 0 {
            return if d > 0 { 1 } else { -1 };
        }
    }
    0
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct UpdateInfo {
    pub current: String,
    pub latest: Option<String>,
    pub newer: bool,
    pub url: Option<String>,
    pub note: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpdateAsset {
    pub name: String,
    pub url: String,
    pub size: u64,
    /// SHA-256 (64 lower-case hex) GitHub computed for the asset (`digest: "sha256:…"`); the download must match it.
    pub sha256: Option<String>,
}

/// GitHub's asset digest, `sha256:<64 hex>`, as lower-case hex. Anything else is None.
pub fn sha256_of_digest(d: Option<&str>) -> Option<String> {
    let hex = d?.strip_prefix("sha256:")?;
    (hex.len() == 64 && hex.bytes().all(|b| b.is_ascii_hexdigit())).then(|| hex.to_ascii_lowercase())
}

/// This platform's installer among a release's assets: right extension, served from this repository's releases, sane size.
pub fn pick_installer(assets: &Value, platform: &str) -> Option<UpdateAsset> {
    let ext = match platform {
        "win32" => ".exe",
        "darwin" => ".dmg",
        "linux" => ".appimage",
        _ => return None,
    };
    let prefix = format!("https://github.com/{UPDATE_REPO}/releases/download/");
    for a in assets.as_array()? {
        let name = a.get("name").and_then(Value::as_str).unwrap_or("");
        let url = a.get("browser_download_url").and_then(Value::as_str).unwrap_or("");
        let size = a.get("size").and_then(Value::as_f64).unwrap_or(0.0);
        let lower = name.to_lowercase();
        if !lower.ends_with(ext) || lower.contains("blockmap") || name.contains(['/', '\\']) || name.encode_utf16().count() > 120 {
            continue;
        }
        if !url.starts_with(&prefix) {
            continue;
        }
        if size <= 0.0 || size > MAX_INSTALLER_BYTES as f64 || size.fract() != 0.0 {
            continue;
        }
        let sha256 = sha256_of_digest(a.get("digest").and_then(Value::as_str));
        return Some(UpdateAsset { name: name.into(), url: url.into(), size: size as u64, sha256 });
    }
    None
}

fn tag_of(body: &Value) -> Option<String> {
    body.get("tag_name").and_then(Value::as_str).map(|t| t.chars().take(40).collect())
}

fn strip_v(t: &str) -> String {
    t.strip_prefix(['v', 'V']).unwrap_or(t).to_string()
}

/// The latest release's installer for this platform, when it is newer than `current`.
pub async fn latest_installer(current: &str, http: &dyn Http) -> Option<(String, UpdateAsset)> {
    let res = http.get(&latest_url(), HEADERS, Duration::from_secs(10)).await.ok()?;
    if !res.ok() {
        return None;
    }
    let body = res.json().unwrap_or(Value::Null);
    let tag = tag_of(&body)?;
    if compare_versions(&tag, current) <= 0 {
        return None;
    }
    let asset = pick_installer(body.get("assets").unwrap_or(&Value::Null), platform())?;
    Some((strip_v(&tag), asset))
}

pub async fn check_for_update(current: &str, http: &dyn Http) -> UpdateInfo {
    let none = |note: &str| UpdateInfo { current: current.into(), latest: None, newer: false, url: None, note: Some(note.into()) };
    let res = match http.get(&latest_url(), HEADERS, Duration::from_secs(10)).await {
        Ok(r) => r,
        Err(_) => return none("Could not reach GitHub. Check your connection and try again."),
    };
    if res.status == 404 {
        return none("No releases have been published yet.");
    }
    if !res.ok() {
        return none(&format!("GitHub answered {}. Try again later.", res.status));
    }
    let body = res.json().unwrap_or(Value::Null);
    let Some(tag) = tag_of(&body) else { return none("The latest release has no version tag.") };
    let url = body
        .get("html_url")
        .and_then(Value::as_str)
        .filter(|u| u.starts_with(&format!("https://github.com/{UPDATE_REPO}/")))
        .map(String::from);
    let newer = compare_versions(&tag, current) > 0;
    UpdateInfo { current: current.into(), latest: Some(strip_v(&tag)), newer, url, note: if newer { None } else { Some("You have the latest version.".into()) } }
}

/// Streams the installer to `dir`, refusing anything larger than the release said or than the cap, and anything whose
/// SHA-256 differs from the one GitHub published for the asset (an asset without one is not installed). Returns its path.
pub async fn download_installer(asset: &UpdateAsset, dir: &Path) -> Result<PathBuf, String> {
    let Some(expected) = asset.sha256.clone() else {
        return Err("The release lists no checksum for the installer, so it was not downloaded. Get it from the website instead.".into());
    };
    tokio::fs::create_dir_all(dir).await.map_err(|e| e.to_string())?;
    let file = dir.join(&asset.name);
    let client = reqwest::Client::builder().timeout(Duration::from_secs(600)).build().map_err(|e| e.to_string())?;
    let mut res = client.get(&asset.url).header("user-agent", "Orbyte-IDE").send().await.map_err(|_| "The download failed.".to_string())?;
    if !res.status().is_success() {
        return Err(format!("The download failed ({}).", res.status().as_u16()));
    }
    let result = async {
        use tokio::io::AsyncWriteExt;
        let mut out = tokio::fs::File::create(&file).await.map_err(|e| e.to_string())?;
        let mut got: u64 = 0;
        let mut hasher = <sha2::Sha256 as sha2::Digest>::new();
        while let Some(chunk) = res.chunk().await.map_err(|_| "The download failed.".to_string())? {
            got += chunk.len() as u64;
            if got > asset.size || got > MAX_INSTALLER_BYTES {
                return Err("The download was larger than the release said; it was discarded.".to_string());
            }
            sha2::Digest::update(&mut hasher, &chunk);
            out.write_all(&chunk).await.map_err(|e| e.to_string())?;
        }
        out.flush().await.map_err(|e| e.to_string())?;
        if got != asset.size {
            return Err("The download was incomplete; it was discarded.".to_string());
        }
        if hex::encode(sha2::Digest::finalize(hasher)) != expected {
            return Err("The download's SHA-256 does not match the one GitHub published; it was discarded and nothing was installed.".to_string());
        }
        Ok(())
    }
    .await;
    match result {
        Ok(()) => Ok(file),
        Err(e) => {
            let _ = tokio::fs::remove_file(&file).await;
            Err(e)
        }
    }
}

/// A downloaded, verified installer waiting for Orbyte to close (`updates/ready.json`).
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq)]
pub struct ReadyUpdate {
    pub version: String,
    pub file: String,
    pub sha256: String,
}
const READY: &str = "ready.json";

pub fn mark_ready(dir: &Path, r: &ReadyUpdate) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    std::fs::write(dir.join(READY), serde_json::to_vec(r).unwrap_or_default())
}
/// Starts the installer detached from Orbyte (it keeps running after Orbyte exits). `silent` passes /S.
pub fn start_installer(file: &Path, silent: bool) -> std::io::Result<()> {
    let mut cmd = std::process::Command::new(file);
    if silent {
        cmd.arg("/S");
    }
    cmd.spawn().map(|_| ())
}

/// Forgets the ready record but keeps the file (the installer is about to run from it).
pub fn clear_ready_record(dir: &Path) {
    let _ = std::fs::remove_file(dir.join(READY));
}
pub fn clear_ready(dir: &Path) {
    if let Ok(r) = serde_json::from_slice::<ReadyUpdate>(&std::fs::read(dir.join(READY)).unwrap_or_default()) {
        if is_plain_name(&r.file) {
            let _ = std::fs::remove_file(dir.join(&r.file));
        }
    }
    let _ = std::fs::remove_file(dir.join(READY));
}
fn is_plain_name(n: &str) -> bool {
    !n.is_empty() && n.len() <= 120 && n.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c)) && n.to_ascii_lowercase().ends_with(".exe")
}

/// The ready installer, if there is one for a version newer than `current` and the file on disk still has the
/// SHA-256 that was checked at download. Anything else (older, missing, changed) is cleared and None returned.
pub fn ready_installer(dir: &Path, current: &str) -> Option<(String, PathBuf)> {
    let raw = std::fs::read(dir.join(READY)).ok()?;
    let ok = serde_json::from_slice::<ReadyUpdate>(&raw).ok().and_then(|r| {
        if !is_plain_name(&r.file) || compare_versions(&r.version, current) <= 0 {
            return None;
        }
        let path = dir.join(&r.file);
        let bytes = std::fs::read(&path).ok()?;
        (hex::encode(<sha2::Sha256 as sha2::Digest>::digest(&bytes)) == r.sha256).then_some((r.version, path))
    });
    if ok.is_none() {
        clear_ready(dir);
    }
    ok
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::http::HttpResponse;
    use serde_json::json;

    pub struct Reply(pub Result<(u16, Value), String>);
    #[async_trait::async_trait]
    impl Http for Reply {
        async fn get(&self, _url: &str, _h: &[(&str, &str)], _t: Duration) -> Result<HttpResponse, String> {
            self.0.clone().map(|(status, b)| HttpResponse { status, body: b.to_string().into_bytes() })
        }
    }

    #[test]
    fn compares_versions() {
        assert_eq!(compare_versions("v0.2.0", "0.1.9"), 1);
        assert_eq!(compare_versions("1.2", "1.2.0"), 0);
        assert_eq!(compare_versions("1.0.0-beta", "1.0.1"), -1);
    }

    #[tokio::test]
    async fn reports_newer_release() {
        let r = check_for_update("0.1.0", &Reply(Ok((200, json!({ "tag_name": "v0.2.0", "html_url": "https://github.com/raj742133/Orbyte/releases/tag/v0.2.0" }))))).await;
        assert_eq!(r.latest.as_deref(), Some("0.2.0"));
        assert!(r.newer);
        assert_eq!(r.url.as_deref(), Some("https://github.com/raj742133/Orbyte/releases/tag/v0.2.0"));
    }

    #[tokio::test]
    async fn handles_no_releases_foreign_links_and_failure() {
        assert!(check_for_update("0.1.0", &Reply(Ok((404, json!({}))))).await.note.unwrap().contains("No releases"));
        assert!(check_for_update("0.1.0", &Reply(Ok((200, json!({ "tag_name": "v9", "html_url": "https://evil.example/x" }))))).await.url.is_none());
        assert!(check_for_update("0.1.0", &Reply(Err("offline".into()))).await.note.unwrap().contains("Could not reach"));
    }

    #[test]
    fn picks_only_this_repos_installer() {
        let base = "https://github.com/raj742133/Orbyte/releases/download/v2.0.0/";
        let assets = json!([
            { "name": "Orbyte-Setup-2.0.0.exe.blockmap", "browser_download_url": format!("{base}x.blockmap"), "size": 10 },
            { "name": "Orbyte-Setup-2.0.0.exe", "browser_download_url": "https://evil.example/Orbyte.exe", "size": 10 },
            { "name": "Orbyte-Setup-2.0.0.exe", "browser_download_url": format!("{base}Orbyte-Setup-2.0.0.exe"), "size": 1234 },
            { "name": "Orbyte-2.0.0.dmg", "browser_download_url": format!("{base}Orbyte-2.0.0.dmg"), "size": 99 },
        ]);
        assert_eq!(
            pick_installer(&assets, "win32"),
            Some(UpdateAsset { name: "Orbyte-Setup-2.0.0.exe".into(), url: format!("{base}Orbyte-Setup-2.0.0.exe"), size: 1234, sha256: None })
        );
        assert_eq!(pick_installer(&assets, "darwin").unwrap().name, "Orbyte-2.0.0.dmg");
        assert!(pick_installer(&assets, "linux").is_none());
        assert!(pick_installer(&json!("nope"), "win32").is_none());
    }

    #[test]
    fn reads_githubs_sha256_digest_only() {
        let h = "872BCA98cced48592c26c19f3951bc27a707363da6c1be2593a11ed5f4549011";
        assert_eq!(sha256_of_digest(Some(&format!("sha256:{h}"))).as_deref(), Some(h.to_ascii_lowercase().as_str()));
        assert_eq!(sha256_of_digest(Some("sha512:abcd")), None);
        assert_eq!(sha256_of_digest(Some("sha256:xyz")), None);
        assert_eq!(sha256_of_digest(Some(&format!("sha256:{}", &h[..63]))), None);
        assert_eq!(sha256_of_digest(None), None);
        let base = format!("https://github.com/{UPDATE_REPO}/releases/download/v2/");
        let assets = serde_json::json!([{ "name": "Orbyte-Setup.exe", "browser_download_url": format!("{base}Orbyte-Setup.exe"), "size": 5, "digest": format!("sha256:{h}") }]);
        assert_eq!(pick_installer(&assets, "win32").unwrap().sha256.as_deref(), Some(h.to_ascii_lowercase().as_str()));
    }

    #[tokio::test]
    async fn an_installer_without_a_checksum_is_not_downloaded() {
        let a = UpdateAsset { name: "x.exe".into(), url: "https://example.invalid/x.exe".into(), size: 1, sha256: None };
        let dir = std::env::temp_dir().join(format!("orbyte-upd-{}", std::process::id()));
        let e = download_installer(&a, &dir).await.unwrap_err();
        assert!(e.contains("no checksum"), "{e}");
        assert!(!dir.join("x.exe").exists());
        let _ = std::fs::remove_dir(&dir);
    }
}

/// Manual: downloads the real latest installer through `download_installer`, once with GitHub's hash and once with a
/// wrong one. `cargo test -p orbyte-app-services real_download -- --ignored`
#[cfg(test)]
mod real_tests {
    use super::*;
    #[tokio::test]
    #[ignore]
    async fn real_download_checks_the_published_sha256() {
        let text = reqwest::Client::new().get(latest_url()).header("user-agent", "Orbyte-IDE").send().await.unwrap().text().await.unwrap();
        let body: Value = serde_json::from_str(&text).unwrap();
        let asset = pick_installer(&body["assets"], "win32").expect("an installer");
        assert!(asset.sha256.is_some(), "GitHub lists a digest");
        let dir = std::env::temp_dir().join(format!("orbyte-real-upd-{}", std::process::id()));
        let ok = download_installer(&asset, &dir).await.expect("matching hash is accepted");
        assert!(ok.exists());
        std::fs::remove_file(&ok).unwrap();
        let bad = UpdateAsset { sha256: Some("0".repeat(64)), ..asset };
        let e = download_installer(&bad, &dir).await.unwrap_err();
        assert!(e.contains("does not match"), "{e}");
        assert!(!dir.join(&bad.name).exists(), "a mismatching download is deleted");
        let _ = std::fs::remove_dir(&dir);
    }

    #[test]
    fn a_ready_installer_is_used_only_while_newer_and_unchanged() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        let bytes = b"installer bytes";
        std::fs::write(dir.join("Orbyte-Setup.exe"), bytes).unwrap();
        let sha = hex::encode(<sha2::Sha256 as sha2::Digest>::digest(bytes));
        let rec = ReadyUpdate { version: "0.1.8".into(), file: "Orbyte-Setup.exe".into(), sha256: sha.clone() };
        mark_ready(dir, &rec).unwrap();
        assert_eq!(ready_installer(dir, "0.1.7"), Some(("0.1.8".into(), dir.join("Orbyte-Setup.exe"))));
        // Already on that version (or newer): cleared.
        assert_eq!(ready_installer(dir, "0.1.8"), None);
        assert!(!dir.join("ready.json").exists() && !dir.join("Orbyte-Setup.exe").exists());
        // Changed on disk after the check: cleared, not run.
        std::fs::write(dir.join("Orbyte-Setup.exe"), b"something else").unwrap();
        mark_ready(dir, &rec).unwrap();
        assert_eq!(ready_installer(dir, "0.1.7"), None);
        assert!(!dir.join("Orbyte-Setup.exe").exists());
        // A record pointing outside the folder is refused (and nothing outside is touched).
        std::fs::write(d.path().join("keep.txt"), b"x").unwrap();
        mark_ready(dir, &ReadyUpdate { version: "9.9.9".into(), file: "../keep.txt".into(), sha256: sha }).unwrap();
        assert_eq!(ready_installer(dir, "0.1.7"), None);
        assert!(d.path().join("keep.txt").exists());
        // No record at all.
        assert_eq!(ready_installer(dir, "0.1.7"), None);
    }
}
