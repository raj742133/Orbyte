//! The speech worker: a recognizer on its own thread so decoding never blocks the app (R24). Messages in:
//! start / pcm / stop. Out (through a sink): ready / text / stopped / error, and `Exit` if the thread dies.
//! `fake_speech_worker` is the E2E stand-in from `voice-fake.ts`; `spawn_real_worker` runs sherpa-onnx when the
//! crate is built with the `sherpa` feature.
use orbyte_core::AppResult;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::Arc;

#[derive(Debug, Clone, PartialEq)]
pub enum WorkerIn {
    Start { dir: PathBuf },
    Pcm(Vec<f32>),
    Stop,
}

#[derive(Debug, Clone, PartialEq)]
pub enum WorkerOut {
    Ready,
    Text { kind: String, text: String },
    Stopped,
    Error(String),
    /// The worker ended without saying `Stopped` (crash).
    Exit,
}

pub type Sink = Arc<dyn Fn(WorkerOut) + Send + Sync>;

pub trait Worker: Send {
    fn post(&mut self, m: WorkerIn);
    fn kill(&mut self);
}

/// Spawns a worker that reports to `sink`; fails when no recognizer is available.
pub type SpawnWorker = Arc<dyn Fn(Sink) -> AppResult<Box<dyn Worker>> + Send + Sync>;

/// A worker running `body` on its own thread; `kill` stops delivery and lets the thread end.
pub struct ThreadWorker {
    tx: Option<mpsc::Sender<WorkerIn>>,
    alive: Arc<AtomicBool>,
}

impl ThreadWorker {
    pub fn spawn(name: &str, sink: Sink, body: impl FnOnce(mpsc::Receiver<WorkerIn>, &dyn Fn(WorkerOut)) + Send + 'static) -> std::io::Result<Self> {
        let (tx, rx) = mpsc::channel();
        let alive = Arc::new(AtomicBool::new(true));
        let a2 = alive.clone();
        std::thread::Builder::new().name(name.into()).spawn(move || {
            let post = |m: WorkerOut| {
                if a2.load(Ordering::SeqCst) {
                    sink(m);
                }
            };
            let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| body(rx, &post)));
            if r.is_err() {
                post(WorkerOut::Exit);
            }
        })?;
        Ok(Self { tx: Some(tx), alive })
    }
}

impl Worker for ThreadWorker {
    fn post(&mut self, m: WorkerIn) {
        if let Some(tx) = &self.tx {
            let _ = tx.send(m);
        }
    }
    fn kill(&mut self) {
        self.alive.store(false, Ordering::SeqCst);
        self.tx = None;
    }
}

/// E2E-only stand-in for the speech worker: no models, no audio decoding. It speaks a fixed utterance a word at a
/// time as audio chunks arrive (partial), then the whole utterance on stop (final), then done/stopped, the same
/// messages the real worker sends.
pub fn fake_speech_worker(utterance: &str, sink: Sink) -> AppResult<Box<dyn Worker>> {
    let words: Vec<String> = utterance.split_whitespace().map(String::from).collect();
    let w = ThreadWorker::spawn("orbyte-voice-fake", sink, move |rx, post| {
        let mut chunks = 0usize;
        for m in rx {
            match m {
                WorkerIn::Start { .. } => post(WorkerOut::Ready),
                WorkerIn::Pcm(_) => {
                    chunks += 1;
                    let n = words.len().min(chunks.div_ceil(2));
                    if chunks % 2 == 1 && n > 0 {
                        post(WorkerOut::Text { kind: "partial".into(), text: words[..n].join(" ") });
                    }
                }
                WorkerIn::Stop => {
                    if !words.is_empty() {
                        post(WorkerOut::Text { kind: "final".into(), text: words.join(" ") });
                    }
                    post(WorkerOut::Text { kind: "done".into(), text: String::new() });
                    post(WorkerOut::Stopped);
                }
            }
        }
    })
    .map_err(orbyte_core::AppError::internal)?;
    Ok(Box::new(w))
}

/// What `voice:start` says when this build has no recognizer.
pub const NO_ENGINE: &str = "On-device speech recognition is not available in this build: the sherpa-onnx engine is missing (build orbyte-tools with the `sherpa` feature).";

#[cfg(not(feature = "sherpa"))]
pub fn spawn_real_worker(_sink: Sink) -> AppResult<Box<dyn Worker>> {
    Err(crate::provider_not_found(NO_ENGINE))
}

/// Windows 11 ships an older onnxruntime.dll in System32. sherpa-onnx must use the one shipped beside it (next to the
/// app); a System32 copy would crash the process on first use, so refuse instead.
#[cfg(all(windows, feature = "sherpa"))]
pub fn runtime_problem() -> Option<String> {
    use windows::core::w;
    use windows::Win32::System::LibraryLoader::{GetModuleFileNameW, GetModuleHandleW};
    let module = unsafe { GetModuleHandleW(w!("onnxruntime.dll")) }.ok()?;
    let mut buf = [0u16; 1024];
    let n = unsafe { GetModuleFileNameW(Some(module.into()), &mut buf) } as usize;
    let path = String::from_utf16_lossy(&buf[..n]).to_lowercase();
    let system = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into()).to_lowercase();
    path.starts_with(&system).then(|| format!("On-device speech recognition needs the onnxruntime.dll shipped with Orbyte, but Windows' own copy was loaded ({path}). Reinstall Orbyte."))
}
#[cfg(all(not(windows), feature = "sherpa"))]
pub fn runtime_problem() -> Option<String> {
    None
}

/// The real worker: NVIDIA Parakeet (sherpa-onnx, int8, 3 threads) with the energy-gate segmenter.
#[cfg(feature = "sherpa")]
pub fn spawn_real_worker(sink: Sink) -> AppResult<Box<dyn Worker>> {
    use super::segmenter::{Segmenter, RATE};
    use sherpa_onnx::{OfflineModelConfig, OfflineRecognizer, OfflineRecognizerConfig, OfflineTransducerModelConfig};
    if let Some(p) = runtime_problem() {
        return Err(crate::provider_not_found(&p));
    }
    let w = ThreadWorker::spawn("orbyte-voice", sink, move |rx, post| {
        let mut recognizer: Option<OfflineRecognizer> = None;
        let mut seg = Segmenter::default();
        let p = |s: &std::path::Path| Some(s.to_string_lossy().into_owned());
        for m in rx {
            match m {
                WorkerIn::Start { dir } => {
                    let mut config = OfflineRecognizerConfig::default();
                    config.feat_config.sample_rate = RATE as i32;
                    config.feat_config.feature_dim = 80;
                    config.model_config = OfflineModelConfig {
                        transducer: OfflineTransducerModelConfig { encoder: p(&dir.join("parakeet-encoder.int8.onnx")), decoder: p(&dir.join("parakeet-decoder.int8.onnx")), joiner: p(&dir.join("parakeet-joiner.int8.onnx")) },
                        tokens: p(&dir.join("parakeet-tokens.txt")),
                        model_type: Some("nemo_transducer".into()),
                        num_threads: 3,
                        provider: Some("cpu".into()),
                        ..Default::default()
                    };
                    match OfflineRecognizer::create(&config) {
                        Some(r) => {
                            recognizer = Some(r);
                            seg = Segmenter::default();
                            post(WorkerOut::Ready);
                        }
                        None => post(WorkerOut::Error("Could not load the speech models".into())),
                    }
                }
                WorkerIn::Pcm(samples) => {
                    if let Some(r) = &recognizer {
                        let mut decode = |x: &[f32]| {
                            let s = r.create_stream();
                            s.accept_waveform(RATE as i32, x);
                            r.decode(&s);
                            s.get_result().map(|x| x.text).unwrap_or_default()
                        };
                        seg.feed(samples, &mut decode, &mut |k: &str, t: String| post(WorkerOut::Text { kind: k.into(), text: t }));
                    }
                }
                WorkerIn::Stop => {
                    if let Some(r) = recognizer.take() {
                        if seg.speaking() {
                            let mut decode = |x: &[f32]| {
                                let s = r.create_stream();
                                s.accept_waveform(RATE as i32, x);
                                r.decode(&s);
                                s.get_result().map(|x| x.text).unwrap_or_default()
                            };
                            seg.finish(&mut decode, &mut |k: &str, t: String| post(WorkerOut::Text { kind: k.into(), text: t }));
                        }
                        seg = Segmenter::default();
                        post(WorkerOut::Text { kind: "done".into(), text: String::new() });
                        post(WorkerOut::Stopped);
                    }
                }
            }
        }
    })
    .map_err(orbyte_core::AppError::internal)?;
    Ok(Box::new(w))
}
