// On-device dictation manager. The recognizer lives in a utility process (voice-worker) so decoding never blocks main (R24).
// Audio arrives as base64 16 kHz mono Int16 PCM from the renderer; nothing is stored. Transcripts go back only as 'voice:text'.
import type { VoiceProgress, VoiceStatus, VoiceText } from '../shared/schemas/voice';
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
  emitProgress?: (p: VoiceProgress) => void;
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
  let abort: AbortController | null = null;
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
    const ac = new AbortController();
    abort = ac;
    let file = '';
    let fileGot = 0;
    let fileTotal = 0;
    let lastSent = 0;
    const send = (state: VoiceProgress['state']) => deps.emitProgress?.({ state, file, fileReceived: fileGot, fileTotal, received, total: MODEL_BYTES, error });
    void download(
      deps.dir,
      (n, name, got, size) => {
        received += n;
        file = name;
        fileGot = got;
        fileTotal = size;
        const now = Date.now();
        if (now - lastSent >= 100) {
          lastSent = now;
          send('downloading');
        }
      },
      undefined,
      undefined,
      undefined,
      ac.signal,
    )
      .then(() => send('done'))
      .catch((e: unknown) => {
        if (ac.signal.aborted) return send('cancelled');
        error = e instanceof AppError ? e.message : 'Model download failed';
        send('error');
      })
      .finally(() => {
        downloading = false;
        abort = null;
      });
    return status();
  }

  /** Stops a running model download; partial files are removed and a later download starts clean. */
  function cancel(): VoiceStatus {
    abort?.abort();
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

  /** Flushes the last words and lets the worker re-transcribe with Parakeet; it exits on 'stopped' (or after 2 minutes). */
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

  return { status, startDownload, cancel, start, audio, stop, dispose: end };
}
export type Voice = ReturnType<typeof createVoice>;

export function voiceHandlers(v: Voice) {
  return {
    'voice:status': () => v.status(),
    'voice:download': () => v.startDownload(),
    'voice:start': () => v.start(),
    'voice:audio': ({ pcm }: { pcm: string }) => (v.audio(pcm), {}),
    'voice:stop': () => v.stop(),
    'voice:cancel': () => v.cancel(),
  } satisfies Partial<Handlers>;
}
