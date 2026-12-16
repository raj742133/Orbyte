//! Speech models for on-device dictation. Pinned by revision, size and SHA-256; downloaded only after the user asks
//! (rule 14), only from this one host, into the app's own data folder. A file that fails its hash is deleted, never used.
use futures::future::BoxFuture;
use futures::stream::BoxStream;
use futures::StreamExt;
use orbyte_core::{AppError, AppResult, CancellationToken, ErrorCode};
use sha2::{Digest, Sha256};
use std::path::Path;
use std::sync::Arc;
use tokio::io::AsyncWriteExt;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelFile {
    pub name: String,
    pub size: u64,
    pub sha256: String,
    /// Base URL when different from the default one.
    pub repo: Option<String>,
    /// File name in that repo, when it differs from the local name.
    pub remote: Option<String>,
}

/// NVIDIA Parakeet TDT 0.6B v2 (int8, CC-BY-4.0), the only dictation model. Revision-pinned.
pub const PARAKEET: &str = "https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8/resolve/84b478d541cdbf0c296a7ab5f1e20a6f8f998114/";

pub fn model_files() -> Vec<ModelFile> {
    let f = |name: &str, remote: &str, size: u64, sha256: &str| ModelFile { name: name.into(), size, sha256: sha256.into(), repo: Some(PARAKEET.into()), remote: Some(remote.into()) };
    vec![
        f("parakeet-encoder.int8.onnx", "encoder.int8.onnx", 652282309, "92a10bd9c23936ea0566c29f963bc57c2a5df4261b6a8921c39abea66557ca8b"),
        f("parakeet-decoder.int8.onnx", "decoder.int8.onnx", 7257753, "4d097bae3bac5c96018d5293ba39f1b657296102b142affda40378f38b020f41"),
        f("parakeet-joiner.int8.onnx", "joiner.int8.onnx", 1739080, "77a29f3e5ac7d37074e0af465391b80f314015d5b97f0f90c6c7767f1d56f428"),
        f("parakeet-tokens.txt", "tokens.txt", 9384, "ec182b70dd42113aff6c5372c75cac58c952443eb22322f57bbd7f53977d497d"),
    ]
}

/// Total download size (the sum of `model_files()` sizes).
pub const MODEL_BYTES: u64 = 661_288_526;

pub fn models_present(dir: &Path) -> bool {
    model_files().iter().all(|f| std::fs::metadata(dir.join(&f.name)).map(|m| m.len() == f.size).unwrap_or(false))
}

/// A response: HTTP status and the body as a stream of chunks.
pub type Body = BoxStream<'static, Result<Vec<u8>, String>>;
/// `fetch(url)`; injectable for tests.
pub type FetchFn = Arc<dyn Fn(String) -> BoxFuture<'static, Result<(u16, Body), String>> + Send + Sync>;
/// `(bytes in this chunk, file name, file bytes so far, file size)`.
pub type OnBytes<'a> = &'a mut (dyn FnMut(u64, &str, u64, u64) + Send);

/// The real fetch: reqwest with rustls, redirects followed, no proxy from the environment (like Node's fetch).
pub fn http_fetch() -> FetchFn {
    Arc::new(|url: String| {
        Box::pin(async move {
            let client = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::limited(20)).connect_timeout(std::time::Duration::from_secs(30)).build().map_err(|e| e.to_string())?;
            let res = client.get(url).send().await.map_err(|e| e.to_string())?;
            let status = res.status().as_u16();
            let body: Body = res.bytes_stream().map(|c| c.map(|b| b.to_vec()).map_err(|e| e.to_string())).boxed();
            Ok((status, body))
        })
    })
}

fn failed(msg: impl Into<String>) -> AppError {
    AppError::new(ErrorCode::ProviderFailed, msg)
}

/// Downloads missing files; each is hashed while streaming and moved into place only if it matches.
/// Failures that are not our own checks (network, disk) are reported as "Model download failed".
pub async fn download_models(dir: &Path, on_bytes: OnBytes<'_>, fetch: &FetchFn, base: Option<&str>, files: &[ModelFile], cancel: &CancellationToken) -> AppResult<()> {
    let base = base.unwrap_or(PARAKEET);
    tokio::fs::create_dir_all(dir).await.map_err(|_| failed("Model download failed"))?;
    for f in files {
        let dest = dir.join(&f.name);
        if std::fs::metadata(&dest).map(|m| m.len() == f.size).unwrap_or(false) {
            on_bytes(f.size, &f.name, f.size, f.size);
            continue;
        }
        let root = match (&f.repo, base == PARAKEET) {
            (Some(repo), true) => repo.as_str(),
            _ => base,
        };
        let url = format!("{root}{}", f.remote.as_deref().unwrap_or(&f.name));
        let (status, mut body) = tokio::select! {
            r = fetch(url) => r.map_err(|_| failed("Model download failed"))?,
            _ = cancel.cancelled() => return Err(failed("Model download cancelled")),
        };
        if !(200..300).contains(&status) {
            return Err(failed(format!("Model download failed ({status})")));
        }
        let tmp = dir.join(format!("{}.part", f.name));
        let result: AppResult<()> = async {
            let mut out = tokio::fs::File::create(&tmp).await.map_err(|_| failed("Model download failed"))?;
            let mut hash = Sha256::new();
            let mut got: u64 = 0;
            loop {
                let chunk = tokio::select! {
                    c = body.next() => c,
                    _ = cancel.cancelled() => return Err(failed("Model download cancelled")),
                };
                let Some(chunk) = chunk else { break };
                let chunk = chunk.map_err(|_| failed("Model download failed"))?;
                got += chunk.len() as u64;
                if got > f.size {
                    return Err(failed("Model file is larger than expected"));
                }
                hash.update(&chunk);
                on_bytes(chunk.len() as u64, &f.name, got, f.size);
                out.write_all(&chunk).await.map_err(|_| failed("Model download failed"))?;
                if cancel.is_cancelled() {
                    return Err(failed("Model download cancelled"));
                }
            }
            out.flush().await.map_err(|_| failed("Model download failed"))?;
            drop(out);
            if got != f.size || hex::encode(hash.finalize()) != f.sha256 {
                return Err(failed(format!("Model file {} failed its integrity check", f.name)));
            }
            tokio::fs::rename(&tmp, &dest).await.map_err(|_| failed("Model download failed"))
        }
        .await;
        if result.is_err() {
            let _ = tokio::fs::remove_file(&tmp).await;
        }
        result?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use parking_lot::Mutex;

    const BODY: &[u8] = b"hello model";
    fn file() -> ModelFile {
        ModelFile { name: "m.bin".into(), size: BODY.len() as u64, sha256: hex::encode(Sha256::digest(BODY)), repo: None, remote: None }
    }
    fn reply(b: &'static [u8], status: u16) -> FetchFn {
        Arc::new(move |_u| Box::pin(async move { Ok((status, futures::stream::iter(vec![Ok(b[..b.len() / 2].to_vec()), Ok(b[b.len() / 2..].to_vec())]).boxed())) }))
    }
    fn none() -> impl FnMut(u64, &str, u64, u64) + Send {
        |_, _, _, _| {}
    }

    #[tokio::test]
    async fn pins_the_parakeet_files_by_revision_size_and_hash_under_local_names() {
        let w = model_files();
        assert_eq!(w.len(), 4);
        assert_eq!(w.iter().map(|f| f.size).sum::<u64>(), MODEL_BYTES);
        let names: std::collections::HashSet<_> = w.iter().map(|f| &f.name).collect();
        assert_eq!(names.len(), 4);
        assert_eq!(w.iter().find(|f| f.name == "parakeet-tokens.txt").unwrap().remote.as_deref(), Some("tokens.txt"));
        let rev = regex::Regex::new(r"sherpa-onnx-nemo-parakeet-tdt-0\.6b-v2-int8/resolve/[0-9a-f]{40}/$").unwrap();
        for f in &w {
            assert!(f.name.starts_with("parakeet-"));
            assert!(regex::Regex::new("^[0-9a-f]{64}$").unwrap().is_match(&f.sha256));
            assert!(rev.is_match(f.repo.as_ref().unwrap()));
        }
        let urls = Arc::new(Mutex::new(Vec::new()));
        let u2 = urls.clone();
        let fetch: FetchFn = Arc::new(move |u| {
            u2.lock().push(u);
            Box::pin(async { Ok((200u16, futures::stream::iter(vec![Ok(BODY.to_vec())]).boxed())) })
        });
        let d = tempfile::tempdir().unwrap();
        let f2 = ModelFile { name: "local.bin".into(), remote: Some("m.bin".into()), repo: Some("https://w/".into()), ..file() };
        download_models(d.path(), &mut none(), &fetch, None, &[f2], &CancellationToken::new()).await.unwrap();
        assert_eq!(*urls.lock(), vec!["https://w/m.bin".to_string()]);
    }

    #[tokio::test]
    async fn keeps_a_file_only_when_size_and_sha256_match() {
        let d = tempfile::tempdir().unwrap();
        let mut seen = 0u64;
        download_models(d.path(), &mut |n, _, _, _| seen += n, &reply(BODY, 200), Some("https://x/"), &[file()], &CancellationToken::new()).await.unwrap();
        assert_eq!(std::fs::read(d.path().join("m.bin")).unwrap(), BODY);
        assert_eq!(seen, BODY.len() as u64);
        // Already there: not fetched again, still reported.
        let fail: FetchFn = Arc::new(|_| Box::pin(async { Err("should not fetch".to_string()) }));
        download_models(d.path(), &mut none(), &fail, Some("https://x/"), &[file()], &CancellationToken::new()).await.unwrap();
    }

    #[tokio::test]
    async fn deletes_a_file_with_the_right_size_but_the_wrong_hash() {
        let d = tempfile::tempdir().unwrap();
        let e = download_models(d.path(), &mut none(), &reply(b"HELLO MODEL", 200), Some("https://x/"), &[file()], &CancellationToken::new()).await.unwrap_err();
        assert!(e.message.contains("integrity"), "{}", e.message);
        assert!(!d.path().join("m.bin").exists());
        assert!(!d.path().join("m.bin.part").exists());
    }

    #[tokio::test]
    async fn reports_per_file_progress_while_streaming() {
        let d = tempfile::tempdir().unwrap();
        let mut calls: Vec<(u64, String, u64, u64)> = vec![];
        download_models(d.path(), &mut |n, name, got, size| calls.push((n, name.to_string(), got, size)), &reply(BODY, 200), Some("https://x/"), &[file()], &CancellationToken::new()).await.unwrap();
        assert!(calls.len() > 1);
        let last = calls.last().unwrap();
        assert_eq!((last.1.as_str(), last.2, last.3), ("m.bin", BODY.len() as u64, BODY.len() as u64));
        assert_eq!(calls.iter().map(|c| c.0).sum::<u64>(), BODY.len() as u64);
    }

    #[tokio::test]
    async fn aborts_on_cancel_and_leaves_no_partial_or_final_file() {
        let d = tempfile::tempdir().unwrap();
        let tok = CancellationToken::new();
        let slow: FetchFn = Arc::new(|_| Box::pin(async { Ok((200u16, futures::stream::iter(vec![Ok(BODY[..3].to_vec())]).chain(futures::stream::pending()).boxed())) }));
        let t2 = tok.clone();
        let r = download_models(d.path(), &mut move |_, _, _, _| t2.cancel(), &slow, Some("https://x/"), &[file()], &tok).await;
        assert!(r.is_err());
        assert!(!d.path().join("m.bin").exists());
        assert!(!d.path().join("m.bin.part").exists());
    }

    #[tokio::test]
    async fn rejects_an_http_error_and_an_oversized_body() {
        let d = tempfile::tempdir().unwrap();
        let e = download_models(d.path(), &mut none(), &reply(BODY, 404), Some("https://x/"), &[file()], &CancellationToken::new()).await.unwrap_err();
        assert!(e.message.contains("404"));
        assert!(download_models(d.path(), &mut none(), &reply(b"hello modelhello model", 200), Some("https://x/"), &[file()], &CancellationToken::new()).await.is_err());
        assert!(!d.path().join("m.bin").exists());
        assert!(!d.path().join("m.bin.part").exists());
    }
}
