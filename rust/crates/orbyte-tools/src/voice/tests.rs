use super::*;
use worker::fake_speech_worker;

/// A worker that records what it is sent; the test drives its messages through the captured sink.
#[derive(Clone, Default)]
struct Probe {
    sent: Arc<Mutex<Vec<WorkerIn>>>,
    killed: Arc<Mutex<bool>>,
    sink: Arc<Mutex<Option<Sink>>>,
}
struct ProbeWorker(Probe);
impl Worker for ProbeWorker {
    fn post(&mut self, m: WorkerIn) {
        self.0.sent.lock().push(m);
    }
    fn kill(&mut self) {
        *self.0.killed.lock() = true;
    }
}
impl Probe {
    fn spawner(&self) -> SpawnWorker {
        let p = self.clone();
        Arc::new(move |sink| {
            *p.sink.lock() = Some(sink);
            Ok(Box::new(ProbeWorker(p.clone())) as Box<dyn Worker>)
        })
    }
    fn say(&self, m: WorkerOut) {
        let s = self.sink.lock().clone().unwrap();
        s(m);
    }
    fn killed(&self) -> bool {
        *self.killed.lock()
    }
}

type Events = Arc<Mutex<Vec<Value>>>;

fn deps(present: bool, spawn: SpawnWorker, texts: &Events, progress: &Events) -> VoiceDeps {
    let t = texts.clone();
    let p = progress.clone();
    VoiceDeps {
        dir: PathBuf::from("x"),
        spawn_worker: spawn,
        emit: Arc::new(move |v| t.lock().push(v)),
        emit_progress: Arc::new(move |v| p.lock().push(v)),
        download: Arc::new(|_, _, _| Box::pin(async { Ok(()) })),
        present: Arc::new(move |_| present),
        stop_grace: Duration::from_secs(120),
    }
}

#[test]
fn refuses_to_start_without_models_and_reports_missing() {
    let ev = Events::default();
    let v = Voice::new(deps(false, Probe::default().spawner(), &ev, &ev));
    assert_eq!(v.status().state, "missing");
    let e = v.start().unwrap_err();
    assert_eq!(e.code, orbyte_core::ErrorCode::NotFound);
    assert!(e.message.contains("not downloaded"));
}

#[test]
fn converts_pcm_to_floats_relays_text_and_shuts_the_worker_down_on_stop() {
    let f = Probe::default();
    let texts = Events::default();
    let v = Voice::new(deps(true, f.spawner(), &texts, &Events::default()));
    assert_eq!(v.start().unwrap().state, "listening");
    assert_eq!(f.sent.lock()[0], WorkerIn::Start { dir: PathBuf::from("x") });
    let mut pcm = Vec::new();
    pcm.extend_from_slice(&16384i16.to_le_bytes());
    pcm.extend_from_slice(&(-32768i16).to_le_bytes());
    let b64 = base64::engine::general_purpose::STANDARD.encode(&pcm);
    v.audio(&b64);
    assert_eq!(f.sent.lock()[1], WorkerIn::Pcm(vec![0.5, -1.0]));
    f.say(WorkerOut::Text { kind: "partial".into(), text: "hi".into() });
    assert_eq!(*texts.lock(), vec![json!({ "kind": "partial", "text": "hi" })]);
    assert_eq!(v.stop().state, "ready");
    assert_eq!(f.sent.lock().last(), Some(&WorkerIn::Stop));
    v.audio(&b64);
    assert_eq!(f.sent.lock().iter().filter(|m| matches!(m, WorkerIn::Pcm(_))).count(), 1);
    v.dispose();
    assert!(f.killed());
}

#[test]
fn relays_the_refined_transcript_and_exits_the_worker_when_it_reports_stopped() {
    let f = Probe::default();
    let texts = Events::default();
    let v = Voice::new(deps(true, f.spawner(), &texts, &Events::default()));
    v.start().unwrap();
    v.stop();
    assert!(!f.killed());
    f.say(WorkerOut::Text { kind: "refined".into(), text: "Hello, world.".into() });
    f.say(WorkerOut::Text { kind: "done".into(), text: String::new() });
    f.say(WorkerOut::Stopped);
    assert_eq!(*texts.lock(), vec![json!({ "kind": "refined", "text": "Hello, world." }), json!({ "kind": "done", "text": "" })]);
    assert!(f.killed());
}

#[test]
fn relays_a_notice_without_ending_the_session() {
    let f = Probe::default();
    let texts = Events::default();
    let v = Voice::new(deps(true, f.spawner(), &texts, &Events::default()));
    v.start().unwrap();
    f.say(WorkerOut::Text { kind: "notice".into(), text: "past 5 minutes".into() });
    assert_eq!(*texts.lock(), vec![json!({ "kind": "notice", "text": "past 5 minutes" })]);
    assert!(!f.killed());
}

#[test]
fn surfaces_a_worker_error_and_stops_listening() {
    let f = Probe::default();
    let v = Voice::new(deps(true, f.spawner(), &Events::default(), &Events::default()));
    v.start().unwrap();
    f.say(WorkerOut::Error("boom".into()));
    let s = v.status();
    assert_eq!(s.state, "ready");
    assert_eq!(s.error.as_deref(), Some("boom"));
    assert!(f.killed());
    // A crash without a message gets the generic one; messages from an old worker are ignored.
    let old = f.sink.lock().clone().unwrap();
    v.start().unwrap();
    old(WorkerOut::Error("stale".into()));
    assert_eq!(v.status().state, "listening");
    f.say(WorkerOut::Exit);
    assert_eq!(v.status().error.as_deref(), Some("Speech recognizer stopped unexpectedly"));
}

#[test]
fn stop_grace_ends_a_worker_that_never_reports_stopped() {
    let f = Probe::default();
    let mut d = deps(true, f.spawner(), &Events::default(), &Events::default());
    d.stop_grace = Duration::from_millis(50);
    let v = Voice::new(d);
    v.start().unwrap();
    v.stop();
    std::thread::sleep(Duration::from_millis(500));
    assert!(f.killed());
}

#[tokio::test]
async fn emits_throttled_progress_then_done_cancel_reports_cancelled_and_a_retry_can_start() {
    #[derive(Clone, Copy, PartialEq)]
    enum Mode {
        Ok,
        Hang,
        Fail,
    }
    let mode = Arc::new(Mutex::new(Mode::Hang));
    let m2 = mode.clone();
    let progress = Events::default();
    let mut d = deps(false, Probe::default().spawner(), &Events::default(), &progress);
    d.download = Arc::new(move |_dir, mut on: OnBytesBox, cancel: CancellationToken| {
        let mode = *m2.lock();
        Box::pin(async move {
            on(10, "a.bin", 10, 100);
            on(10, "a.bin", 20, 100);
            match mode {
                Mode::Hang => {
                    cancel.cancelled().await;
                    Err(AppError::new(orbyte_core::ErrorCode::ProviderFailed, "Model download cancelled"))
                }
                Mode::Fail => Err(AppError::new(orbyte_core::ErrorCode::Internal, "x")),
                Mode::Ok => Ok(()),
            }
        })
    });
    let v = Voice::new(d);
    assert_eq!(v.start_download().state, "downloading");
    tokio::time::sleep(Duration::from_millis(20)).await;
    // throttled: two quick callbacks produce one event
    assert_eq!(progress.lock().len(), 1);
    assert_eq!(progress.lock()[0], json!({ "state": "downloading", "file": "a.bin", "fileReceived": 10, "fileTotal": 100, "received": 10, "total": MODEL_BYTES, "error": null }));
    v.cancel();
    tokio::time::sleep(Duration::from_millis(20)).await;
    assert_eq!(progress.lock().last().unwrap()["state"], "cancelled");
    let s = v.status();
    assert_eq!((s.state, s.error.clone()), ("missing", None));
    *mode.lock() = Mode::Fail;
    v.start_download();
    tokio::time::sleep(Duration::from_millis(20)).await;
    let last = progress.lock().last().unwrap().clone();
    assert_eq!((last["state"].clone(), last["error"].clone()), (json!("error"), json!("Model download failed")));
    assert_eq!(v.status().error.as_deref(), Some("Model download failed"));
    *mode.lock() = Mode::Ok;
    v.start_download();
    tokio::time::sleep(Duration::from_millis(20)).await;
    let last = progress.lock().last().unwrap().clone();
    assert_eq!((last["state"].clone(), last["error"].clone()), (json!("done"), Value::Null));
}

#[test]
fn fake_worker_speaks_word_by_word_then_final_done_stopped() {
    let texts = Events::default();
    let v = Voice::new(deps(true, Arc::new(|sink| fake_speech_worker("open the file", sink)), &texts, &Events::default()));
    v.start().unwrap();
    for _ in 0..4 {
        v.audio("AAAAAA==");
    }
    v.stop();
    let deadline = Instant::now() + Duration::from_secs(5);
    while v.state.lock().worker.is_some() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(
        *texts.lock(),
        vec![json!({ "kind": "partial", "text": "open" }), json!({ "kind": "partial", "text": "open the" }), json!({ "kind": "final", "text": "open the file" }), json!({ "kind": "done", "text": "" })]
    );
    assert_eq!(v.status().state, "ready");
}

#[cfg(not(feature = "sherpa"))]
#[tokio::test]
async fn handlers_without_an_engine() {
    let mut r = Router::new();
    crate::register(&mut r);
    let s = orbyte_core::Services::for_tests();
    let v = r.dispatch(&s, "voice:status", true, Value::Null).await;
    assert_eq!(v, json!({ "ok": true, "data": { "state": "missing", "downloadBytes": MODEL_BYTES, "receivedBytes": 0, "error": null } }));
    let v = r.dispatch(&s, "voice:start", true, json!({})).await;
    assert_eq!(v["code"], "NOT_FOUND");
    assert_eq!(r.dispatch(&s, "voice:audio", true, json!({ "pcm": "AAAA" })).await, json!({ "ok": true, "data": {} }));
    assert_eq!(r.dispatch(&s, "voice:audio", true, json!({ "pcm": "A".repeat(90_001) })).await["code"], "VALIDATION");
    assert_eq!(r.dispatch(&s, "voice:stop", true, json!({})).await["data"]["state"], "missing");
    assert_eq!(r.dispatch(&s, "voice:cancel", true, json!({})).await["data"]["state"], "missing");
    assert_eq!(r.dispatch(&s, "voice:status", true, json!({ "x": 1 })).await["code"], "VALIDATION");
    // Models present but no recognizer in this build: a clear PROVIDER_NOT_FOUND.
    let v = Voice::new(deps(true, Arc::new(worker::spawn_real_worker), &Events::default(), &Events::default()));
    let e = v.start().unwrap_err();
    assert_eq!(e.code, orbyte_core::ErrorCode::ProviderNotFound);
    assert!(e.message.contains("sherpa-onnx"));
    assert_eq!(v.status().state, "ready");
}

/// The real engine on real speech: NVIDIA Parakeet through sherpa-onnx 2.0.1 transcribes a 16 kHz mono WAV.
/// Needs the downloaded models and a clip, so it is opt-in:
/// build with `cargo test -p orbyte-tools --features sherpa --no-run`, copy the test exe into target/debug (beside the
/// sherpa DLLs; otherwise Windows' own onnxruntime.dll loads and `runtime_problem` refuses), then run it with
/// `ORBYTE_VOICE_MODELS=<dir> ORBYTE_VOICE_WAV=<16 kHz mono file.wav> <exe> real_engine --ignored`.
#[cfg(feature = "sherpa")]
#[test]
#[ignore]
fn real_engine_transcribes_speech() {
    let dir = std::path::PathBuf::from(std::env::var("ORBYTE_VOICE_MODELS").expect("ORBYTE_VOICE_MODELS"));
    let wav = std::fs::read(std::env::var("ORBYTE_VOICE_WAV").expect("ORBYTE_VOICE_WAV")).unwrap();
    let data = wav.windows(4).position(|w| w == b"data").expect("WAV data chunk") + 8;
    let samples: Vec<f32> = wav[data..].chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]]) as f32 / 32768.0).collect();
    let (tx, rx) = std::sync::mpsc::channel();
    let tx = std::sync::Mutex::new(tx);
    let sink: worker::Sink = std::sync::Arc::new(move |o| {
        let _ = tx.lock().unwrap().send(o);
    });
    let mut w = worker::spawn_real_worker(sink).unwrap();
    w.post(worker::WorkerIn::Start { dir });
    assert_eq!(rx.recv_timeout(std::time::Duration::from_secs(60)).unwrap(), worker::WorkerOut::Ready);
    for c in samples.chunks(1600) {
        w.post(worker::WorkerIn::Pcm(c.to_vec()));
    }
    w.post(worker::WorkerIn::Pcm(vec![0.0; 16000]));
    w.post(worker::WorkerIn::Stop);
    let mut text = String::new();
    loop {
        match rx.recv_timeout(std::time::Duration::from_secs(60)).unwrap() {
            worker::WorkerOut::Text { kind, text: t } if kind != "done" => text = format!("{text} {t}"),
            worker::WorkerOut::Stopped => break,
            worker::WorkerOut::Error(e) => panic!("{e}"),
            _ => {}
        }
    }
    let t = text.to_lowercase();
    eprintln!("heard: {text}");
    assert!(t.contains("settings") && t.contains("dark mode"), "heard: {text}");
}
