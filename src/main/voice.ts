// On-device dictation manager. The recognizer lives in a utility process (voice-worker) so decoding never blocks main (R24).
// Audio arrives as base64 16 kHz mono Int16 PCM from the renderer; nothing is stored. Transcripts go back only as 'voice:text'.
import type { VoiceStatus, VoiceText } from '../shared/schemas/voice';
import { AppError } from './errors';
import type { Handlers } from './ipc/router';
import { downloadModels, MODEL_BYTES, modelsPresent } from './voice-models';

export interface VoiceWorker {
  postMessage(m: unknown): void;
  on(event: 'message', cb: (m: any) => void): void;
  on(event: 'exit', cb: () => void): void;
  kill(): void;
}
export interface VoiceDeps {
  dir: string;
  spawnWorker: () => VoiceWorker;
  emit: (t: VoiceText) => void;
  download?: typeof downloadModels;
  present?: (dir: string) => boolean;
}

export function createVoice(deps: VoiceDeps) {
  const present = deps.present ?? modelsPresent;
  const download = deps.download ?? downloadModels;
  let downloading = false;
  let received = 0;
  let error: string | null = null;
  let worker: VoiceWorker | null = null;
  let listening = false;

  function status(): VoiceStatus {
    const state = listening ? 'listening' : downloading ? 'downloading' : present(deps.dir) ? 'ready' : 'missing';
    return { state, downloadBytes: MODEL_BYTES, receivedBytes: received, error };
  }

  function end() {
    listening = false;
    const w = worker;
    worker = null;
    w?.kill();
  }

  async function startDownload(): Promise<VoiceStatus> {
    if (downloading || present(deps.dir)) return status();
    downloading = true;
    received = 0;
    error = null;
    void download(deps.dir, (n) => (received += n))
      .catch((e: unknown) => {
        error = e instanceof AppError ? e.message : 'Model download failed';
      })
      .finally(() => {
        downloading = false;
      });
    return status();
  }

  function start(): VoiceStatus {
    if (listening) return status();
    if (!present(deps.dir)) throw new AppError('NOT_FOUND', 'Speech models are not downloaded yet');
    error = null;
    end();
    const w = deps.spawnWorker();
    worker = w;
    listening = true;
    w.on('message', (m: { type: string; kind?: 'partial' | 'final'; text?: string; message?: string }) => {
      if (w !== worker) return;
      if (m.type === 'text' && m.kind && typeof m.text === 'string') deps.emit({ kind: m.kind, text: m.text.slice(0, 8000) });
      else if (m.type === 'stopped') end();
      else if (m.type === 'error') {
        error = m.message ?? 'Speech recognizer failed';
        end();
      }
    });
    w.on('exit', () => {
      if (w === worker) {
        error ??= 'Speech recognizer stopped unexpectedly';
        end();
      }
    });
    w.postMessage({ type: 'start', dir: deps.dir });
    return status();
  }

  function audio(b64: string) {
    if (!listening || !worker) return;
    const buf = Buffer.from(b64, 'base64');
    const n = buf.length >> 1;
    const samples = new Float32Array(n);
    for (let i = 0; i < n; i++) samples[i] = buf.readInt16LE(i * 2) / 32768;
    worker.postMessage({ type: 'pcm', samples });
  }

  /** Flushes the last words and lets the worker re-transcribe with Whisper; it exits on 'stopped' (or after 2 minutes). */
  function stop(): VoiceStatus {
    const w = worker;
    if (w && listening) {
      w.postMessage({ type: 'stop' });
      listening = false;
      setTimeout(() => {
        if (worker === w) end();
      }, 120_000).unref?.();
    }
    return status();
  }

  return { status, startDownload, start, audio, stop, dispose: end };
}
export type Voice = ReturnType<typeof createVoice>;

export function voiceHandlers(v: Voice) {
  return {
    'voice:status': () => v.status(),
    'voice:download': () => v.startDownload(),
    'voice:start': () => v.start(),
    'voice:audio': ({ pcm }: { pcm: string }) => (v.audio(pcm), {}),
    'voice:stop': () => v.stop(),
  } satisfies Partial<Handlers>;
}
