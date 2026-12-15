//! On-device dictation manager (`voice.ts`). The recognizer lives on its own worker thread so decoding never blocks
//! (R24). Audio arrives as base64 16 kHz mono Int16 PCM from the renderer; nothing is stored. Transcripts go back only
//! as `voice:text`; model download progress as `voice:progress`.
pub mod models;
pub mod segmenter;
pub mod worker;

use base64::Engine as _;
use futures::future::BoxFuture;
use models::{FetchFn, MODEL_BYTES};
use orbyte_core::{AppError, AppResult, CancellationToken, Ctx, Empty, Perm, Router};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};
use worker::{Sink, SpawnWorker, Worker, WorkerIn, WorkerOut};

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VoiceStatus {
    pub state: &'static str,
    pub download_bytes: u64,
    pub received_bytes: u64,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VoiceAudio {
    pub pcm: String,
}

/// `(dir, on_bytes, cancel)`: the model download; injectable for tests.
pub type OnBytesBox = Box<dyn FnMut(u64, &str, u64, u64) + Send>;
pub type DownloadFn = Arc<dyn Fn(PathBuf, OnBytesBox, CancellationToken) -> BoxFuture<'static, AppResult<()>> + Send + Sync>;

pub struct VoiceDeps {
    pub dir: PathBuf,
    pub spawn_worker: SpawnWorker,
    /// `voice:text` payloads.
    pub emit: Arc<dyn Fn(Value) + Send + Sync>,
    /// `voice:progress` payloads.
    pub emit_progress: Arc<dyn Fn(Value) + Send + Sync>,
    pub download: DownloadFn,
    pub present: Arc<dyn Fn(&Path) -> bool + Send + Sync>,
    /// How long a stopped worker may take to finish before it is ended (2 minutes).
    pub stop_grace: Duration,
}

impl VoiceDeps {
    /// Real models, the real download, and the sherpa worker (or none, see `worker::NO_ENGINE`).
    pub fn real(dir: PathBuf, emit: Arc<dyn Fn(Value) + Send + Sync>, emit_progress: Arc<dyn Fn(Value) + Send + Sync>) -> Self {
        Self { dir, spawn_worker: Arc::new(worker::spawn_real_worker), emit, emit_progress, download: real_download(models::http_fetch()), present: Arc::new(models::models_present), stop_grace: Duration::from_secs(120) }
    }
}

pub fn real_download(fetch: FetchFn) -> DownloadFn {
    Arc::new(move |dir: PathBuf, mut on: OnBytesBox, cancel: CancellationToken| {
        let fetch = fetch.clone();
        Box::pin(async move { models::download_models(&dir, &mut *on, &fetch, None, &models::model_files(), &cancel).await })
    })
}

struct State {
    downloading: bool,
    received: u64,
    error: Option<String>,
    worker: Option<(u64, Box<dyn Worker>)>,
    abort: Option<CancellationToken>,
    listening: bool,
    next_gen: u64,
}

#[derive(Default)]
struct Progress {
    file: String,
    file_got: u64,
    file_total: u64,
    last_sent: Option<Instant>,
}

pub struct Voice {
    deps: VoiceDeps,
    state: Mutex<State>,
    me: Weak<Voice>,
}

fn cut(s: &str, max: usize) -> String {
    s.chars().take(max).collect()
}

impl Voice {
    pub fn new(deps: VoiceDeps) -> Arc<Self> {
        Arc::new_cyclic(|me| Self { deps, state: Mutex::new(State { downloading: false, received: 0, error: None, worker: None, abort: None, listening: false, next_gen: 0 }), me: me.clone() })
    }

    fn status_of(&self, s: &State) -> VoiceStatus {
        let state = if s.listening {
            "listening"
        } else if s.downloading {
            "downloading"
        } else if (self.deps.present)(&self.deps.dir) {
            "ready"
        } else {
            "missing"
        };
        VoiceStatus { state, download_bytes: MODEL_BYTES, received_bytes: s.received, error: s.error.as_deref().map(|e| cut(e, 300)) }
    }

    pub fn status(&self) -> VoiceStatus {
        self.status_of(&self.state.lock())
    }

    /// Stops listening and kills the worker (outside the lock).
    fn end(&self) {
        let w = {
            let mut s = self.state.lock();
            s.listening = false;
            s.worker.take()
        };
        if let Some((_, mut w)) = w {
            w.kill();
        }
    }

    pub fn dispose(&self) {
        self.end();
    }

    fn send_progress(&self, state: &str, p: &Progress, received: u64, error: Option<&str>) {
        (self.deps.emit_progress)(json!({ "state": state, "file": cut(&p.file, 120), "fileReceived": p.file_got, "fileTotal": p.file_total, "received": received, "total": MODEL_BYTES, "error": error.map(|e| cut(e, 300)) }));
    }

    /// Starts the model download in the background (needs a Tokio runtime) and returns the status at once.
    pub fn start_download(&self) -> VoiceStatus {
        let mut s = self.state.lock();
        if s.downloading || (self.deps.present)(&self.deps.dir) {
            return self.status_of(&s);
        }
        s.downloading = true;
        s.received = 0;
        s.error = None;
        let cancel = CancellationToken::new();
        s.abort = Some(cancel.clone());
        let status = self.status_of(&s);
        drop(s);
        let progress = Arc::new(Mutex::new(Progress::default()));
        let me = self.me.clone();
        let p2 = progress.clone();
        let on_bytes: OnBytesBox = Box::new(move |n, name, got, size| {
            let Some(v) = me.upgrade() else { return };
            let received = {
                let mut s = v.state.lock();
                s.received += n;
                s.received
            };
            let mut p = p2.lock();
            p.file = name.to_string();
            p.file_got = got;
            p.file_total = size;
            let now = Instant::now();
            if p.last_sent.is_none_or(|t| now.duration_since(t) >= Duration::from_millis(100)) {
                p.last_sent = Some(now);
                v.send_progress("downloading", &p, received, None);
            }
        });
        let fut = (self.deps.download)(self.deps.dir.clone(), on_bytes, cancel.clone());
        let me = self.me.clone();
        tokio::spawn(async move {
            let r = fut.await;
            let Some(v) = me.upgrade() else { return };
            let (received, err) = {
                let mut s = v.state.lock();
                if let Err(e) = &r {
                    if !cancel.is_cancelled() {
                        // Our own checks carry a user-facing message; anything else is a generic failure.
                        s.error = Some(if e.code == orbyte_core::ErrorCode::ProviderFailed { e.message.clone() } else { "Model download failed".into() });
                    }
                }
                s.downloading = false;
                s.abort = None;
                (s.received, s.error.clone())
            };
            let p = progress.lock();
            match r {
                Ok(()) => v.send_progress("done", &p, received, err.as_deref()),
                Err(_) if cancel.is_cancelled() => v.send_progress("cancelled", &p, received, err.as_deref()),
                Err(_) => v.send_progress("error", &p, received, err.as_deref()),
            }
        });
        status
    }

    /// Stops a running model download; partial files are removed and a later download starts clean.
    pub fn cancel(&self) -> VoiceStatus {
        let s = self.state.lock();
        if let Some(a) = &s.abort {
            a.cancel();
        }
        self.status_of(&s)
    }

    pub fn start(&self) -> AppResult<VoiceStatus> {
        if self.state.lock().listening {
            return Ok(self.status());
        }
        if !(self.deps.present)(&self.deps.dir) {
            return Err(AppError::not_found("Speech models are not downloaded yet"));
        }
        self.state.lock().error = None;
        self.end();
        let mut s = self.state.lock();
        s.next_gen += 1;
        let gen = s.next_gen;
        let me = self.me.clone();
        let sink: Sink = Arc::new(move |m: WorkerOut| {
            if let Some(v) = me.upgrade() {
                v.on_message(gen, m);
            }
        });
        let mut w = (self.deps.spawn_worker)(sink)?;
        w.post(WorkerIn::Start { dir: self.deps.dir.clone() });
        s.worker = Some((gen, w));
        s.listening = true;
        Ok(self.status_of(&s))
    }

    fn on_message(&self, gen: u64, m: WorkerOut) {
        {
            let mut s = self.state.lock();
            if s.worker.as_ref().map(|(g, _)| *g) != Some(gen) {
                return;
            }
            match m {
                WorkerOut::Text { kind, text } => {
                    if !kind.is_empty() {
                        (self.deps.emit)(json!({ "kind": kind, "text": cut(&text, 8000) }));
                    }
                    return;
                }
                WorkerOut::Ready => return,
                WorkerOut::Stopped => {}
                WorkerOut::Error(e) => s.error = Some(if e.is_empty() { "Speech recognizer failed".into() } else { e }),
                WorkerOut::Exit => {
                    if s.error.is_none() {
                        s.error = Some("Speech recognizer stopped unexpectedly".into());
                    }
                }
            }
        }
        self.end();
    }

    pub fn audio(&self, b64: &str) {
        let mut s = self.state.lock();
        if !s.listening {
            return;
        }
        let Some((_, w)) = s.worker.as_mut() else { return };
        // Like Buffer.from(b64, 'base64'): bad input decodes to nothing rather than failing.
        let buf = base64::engine::general_purpose::STANDARD.decode(b64.trim()).or_else(|_| base64::engine::general_purpose::STANDARD_NO_PAD.decode(b64.trim().trim_end_matches('='))).unwrap_or_default();
        let samples: Vec<f32> = buf.chunks_exact(2).map(|c| f32::from(i16::from_le_bytes([c[0], c[1]])) / 32768.0).collect();
        w.post(WorkerIn::Pcm(samples));
    }

    /// Flushes the last words and lets the worker finish; it exits on `stopped` (or after the grace period).
    pub fn stop(&self) -> VoiceStatus {
        let mut s = self.state.lock();
        if s.listening {
            if let Some((gen, w)) = s.worker.as_mut() {
                let gen = *gen;
                w.post(WorkerIn::Stop);
                s.listening = false;
                let me = self.me.clone();
                let grace = self.deps.stop_grace;
                std::thread::spawn(move || {
                    std::thread::sleep(grace);
                    if let Some(v) = me.upgrade() {
                        if v.state.lock().worker.as_ref().map(|(g, _)| *g) == Some(gen) {
                            v.end();
                        }
                    }
                });
            }
        }
        self.status_of(&s)
    }
}

/// The app's one voice manager, created on first use: models in `<userData>/voice-models`.
/// Debug builds only (like unpackaged Electron builds): `ORBYTE_E2E_FAKE_SPEECH="one|two"` swaps in the scripted
/// fake transcriber, one utterance per listening session.
fn shared(ctx: &Ctx) -> Arc<Voice> {
    let services = ctx.services.clone();
    let holder = ctx.services.singleton("tools:voice", || {
        let em = services.emitter.clone();
        let em2 = services.emitter.clone();
        let mut deps = VoiceDeps::real(services.user_data.join("voice-models"), Arc::new(move |v| em.emit("voice:text", v)), Arc::new(move |v| em2.emit("voice:progress", v)));
        let fake = if cfg!(debug_assertions) { std::env::var("ORBYTE_E2E_FAKE_SPEECH").ok() } else { None };
        if let Some(f) = fake {
            let queue = Arc::new(Mutex::new(f.split('|').map(String::from).collect::<std::collections::VecDeque<_>>()));
            deps.present = Arc::new(|_| true);
            deps.spawn_worker = Arc::new(move |sink| worker::fake_speech_worker(&queue.lock().pop_front().unwrap_or_default(), sink));
        }
        Voice::new(deps)
    });
    holder.as_ref().clone()
}

pub fn register(r: &mut Router) {
    r.add("voice:status", Perm::Read, |ctx: Ctx, _req: Empty| async move { Ok(shared(&ctx).status()) });
    r.add("voice:download", Perm::Write, |ctx: Ctx, _req: Empty| async move { Ok(shared(&ctx).start_download()) });
    r.add("voice:start", Perm::Write, |ctx: Ctx, _req: Empty| async move { shared(&ctx).start() });
    r.add("voice:audio", Perm::Write, |ctx: Ctx, req: VoiceAudio| async move {
        if req.pcm.chars().count() > 90_000 {
            return Err(AppError::validation("Invalid request at pcm: too long"));
        }
        shared(&ctx).audio(&req.pcm);
        Ok(Empty {})
    });
    r.add("voice:stop", Perm::Read, |ctx: Ctx, _req: Empty| async move { Ok(shared(&ctx).stop()) });
    r.add("voice:cancel", Perm::Write, |ctx: Ctx, _req: Empty| async move { Ok(shared(&ctx).cancel()) });
}

#[cfg(test)]
mod tests;
