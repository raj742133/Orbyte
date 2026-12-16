//! Tool extensions and voice, the Rust twin of `src/main/dev-tools.ts`, `eslint-run.ts` and `voice*.ts`:
//! REST client (`tools:http`), Docker (`tools:dockerList`/`tools:dockerAct`), read-only SQLite (`tools:sql`), the
//! project's own Playwright (`tools:playwright`) and ESLint (`lint:eslint`), and on-device dictation (`voice:*`).
//!
//! Extension switches: like the TS main process, these handlers are not gated by `settings.extensions`; the renderer
//! only shows (and calls) a tool's panel when its extension is on (`isExtensionOn` in `src/renderer`).
//! Each tool runs only on a direct user action. Requests and SQL are user input; docker, lint and test output are
//! untrusted text. Nothing here uses a shell: executables get argv arrays.
use orbyte_core::{AppError, Ctx, Empty, ErrorCode, Perm, Router};
use std::path::{Path, PathBuf};

pub mod docker;
pub mod eslint;
pub mod http;
pub mod playwright;
pub mod sql;
pub mod voice;

pub fn register(r: &mut Router) {
    r.add("tools:http", Perm::Write, |_ctx: Ctx, req: http::HttpRequest| async move { http::send_http(req).await });
    r.add("tools:dockerList", Perm::Read, |ctx: Ctx, _req: Empty| async move { Ok(docker::shared(&ctx).list().await) });
    r.add("tools:dockerAct", Perm::Write, |ctx: Ctx, req: docker::DockerActRequest| async move {
        if req.id.chars().count() > 200 {
            return Err(AppError::validation("Invalid request at id: too long"));
        }
        Ok(docker::shared(&ctx).act(req.action, &req.id).await)
    });
    r.add("tools:sql", Perm::Read, |ctx: Ctx, req: sql::SqlRequest| async move {
        let root = ctx.services.root(&ctx.project_id);
        let file = sql::resolve_db_path(root.as_deref(), &req.path)?;
        tokio::task::spawn_blocking(move || sql::query_sqlite(&file, req.sql.as_deref())).await.map_err(AppError::internal)?
    });
    r.add("tools:playwright", Perm::Write, |ctx: Ctx, req: playwright::PlaywrightRequest| async move {
        let Some(root) = ctx.services.root(&ctx.project_id) else { return Ok(playwright::PlaywrightResult::unavailable()) };
        Ok(playwright::run_playwright(&NodeDeps::detect(root), &req).await)
    });
    r.add("lint:eslint", Perm::Write, |ctx: Ctx, req: eslint::LintRequest| async move {
        if req.path.chars().count() > 1024 {
            return Err(AppError::validation("Invalid request at path: too long"));
        }
        let root = ctx.services.root(&ctx.project_id);
        match root {
            Some(root) if !has_parent_segment(&req.path) && !is_absolute_like(&req.path) => Ok(eslint::run_eslint(&NodeDeps::detect(root), &req.path, &req.text).await),
            _ => Ok(eslint::LintResult::unavailable()),
        }
    });
    voice::register(r);
}

/// How to run the project's own Node tools: the project folder and a `node` executable.
/// (In Electron dev builds the app ran them with its own binary and `ELECTRON_RUN_AS_NODE`; here it is always `node`.)
#[derive(Debug, Clone)]
pub struct NodeDeps {
    pub root: PathBuf,
    pub node: Option<PathBuf>,
}

impl NodeDeps {
    pub fn detect(root: PathBuf) -> Self {
        Self { root, node: orbyte_core::process::which("node") }
    }
}

/// `/(^|[\\/])\.\.([\\/]|$)/` — a `..` path segment.
pub(crate) fn has_parent_segment(p: &str) -> bool {
    p.split(['/', '\\']).any(|s| s == "..")
}

/// Node's `path.isAbsolute` on Windows (plus a leading slash anywhere): `/x`, `\x`, `C:\x`, `C:/x`, `\\server`.
pub(crate) fn is_absolute_like(p: &str) -> bool {
    let b = p.as_bytes();
    p.starts_with('/') || p.starts_with('\\') || (b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/')) || Path::new(p).is_absolute()
}

/// `allowListEnv` from `src/main/process.ts`: the names of inherited variables a child must NOT get.
pub(crate) fn env_not_allowed() -> Vec<String> {
    use once_cell::sync::Lazy;
    use regex::Regex;
    static ALLOW: Lazy<Vec<Regex>> = Lazy::new(|| {
        [
            r"(?i)^(PATH|PATHEXT|COMSPEC|SYSTEMROOT|SYSTEMDRIVE|WINDIR|TEMP|TMP|TMPDIR|HOME|HOMEDRIVE|HOMEPATH|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES|PROGRAMFILES\(X86\)|PROGRAMW6432|COMMONPROGRAMFILES|COMMONPROGRAMFILES\(X86\)|COMMONPROGRAMW6432|USERNAME|USERDOMAIN|COMPUTERNAME|OS|NUMBER_OF_PROCESSORS|PROCESSOR_[A-Z]+|SHELL|TERM|LANG|LANGUAGE|TZ|NO_COLOR|FORCE_COLOR|CI|NODE_ENV|PORT|HOST)$",
            r"(?i)^LC_",
            r"(?i)^XDG_",
            r"(?i)^(HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|REQUESTS_CA_BUNDLE)$",
            r"(?i)^npm_config_(registry|cache|prefix|userconfig|globalconfig|proxy|https_proxy|noproxy)$",
        ]
        .iter()
        .map(|r| Regex::new(r).expect("env allowlist regex"))
        .collect()
    });
    std::env::vars_os().filter_map(|(k, _)| k.into_string().ok()).filter(|k| !ALLOW.iter().any(|r| r.is_match(k))).collect()
}

/// First non-blank line of `s`, or `fallback`, cut to `max` characters.
pub(crate) fn first_line(s: &str, fallback: &str, max: usize) -> String {
    let l = s.split('\n').find(|l| !l.trim().is_empty()).unwrap_or(fallback);
    l.chars().take(max).collect()
}

/// A required-but-nullable field (`z.string().nullable()`): `null` is `None`, a missing key is an error.
pub(crate) fn nullable<'de, D: serde::Deserializer<'de>, T: serde::Deserialize<'de>>(d: D) -> Result<Option<T>, D::Error> {
    <Option<T> as serde::Deserialize>::deserialize(d)
}

#[cfg_attr(feature = "sherpa", allow(dead_code))]
pub(crate) fn provider_not_found(msg: &str) -> AppError {
    AppError::new(ErrorCode::ProviderNotFound, msg)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn path_helpers_match_node() {
        assert!(has_parent_segment("../a"));
        assert!(has_parent_segment("a\\..\\b"));
        assert!(has_parent_segment(".."));
        assert!(!has_parent_segment("a..b/c"));
        for p in ["/etc/x", "\\x", "C:\\x", "c:/x", "\\\\srv\\share"] {
            assert!(is_absolute_like(p), "{p}");
        }
        for p in ["a/b.ts", "src\\x.js", "C:x"] {
            assert!(!is_absolute_like(p), "{p}");
        }
    }

    #[test]
    fn env_allowlist_drops_secrets() {
        std::env::set_var("ORBYTE_TOOLS_TEST_SECRET", "x");
        let drop = env_not_allowed();
        assert!(drop.iter().any(|k| k == "ORBYTE_TOOLS_TEST_SECRET"));
        assert!(!drop.iter().any(|k| k.eq_ignore_ascii_case("PATH")));
    }

    #[tokio::test]
    async fn registers_every_channel_with_contract_permission() {
        let mut r = Router::new();
        register(&mut r);
        let contract: serde_json::Value = serde_json::from_str(orbyte_core::CONTRACT_JSON).unwrap();
        let mine = ["tools:http", "tools:dockerList", "tools:dockerAct", "tools:sql", "tools:playwright", "lint:eslint", "voice:status", "voice:download", "voice:start", "voice:audio", "voice:stop", "voice:cancel"];
        assert_eq!(r.channels().count(), mine.len());
        let channels = contract["channels"].as_array().expect("channels array");
        // Safe mode refuses exactly the write channels, before validation runs.
        let s = orbyte_core::Services::for_tests();
        s.set_safe_mode(true);
        for name in mine {
            assert!(r.has(name), "{name}");
            let c = channels.iter().find(|c| c["name"] == name).unwrap_or_else(|| panic!("{name} not in contract"));
            let v = r.dispatch(&s, name, true, serde_json::json!({ "bogus": 1 })).await;
            let refused = v["code"] == "SAFE_MODE";
            assert_eq!(refused, c["perm"] == "write", "{name}: {v}");
        }
        let ev = contract["events"].as_array().unwrap();
        assert!(ev.iter().any(|e| e == "voice:text") && ev.iter().any(|e| e == "voice:progress"));
    }
}
