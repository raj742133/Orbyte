// Push-to-dictate for the task composer. The microphone is opened only after the user presses the button (and, the first time,
// agrees to the on-device model download). Audio goes to the main process as 16 kHz mono PCM; nothing is stored or uploaded.
import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import type { OrbyteBridge } from '../../shared/ipc/api';
import { confirmDialog } from './ConfirmDialog';

type VoiceApi = OrbyteBridge['voice'];
export interface DownloadView {
  /** Overall bytes received / expected, and the file being fetched. */
  received: number;
  total: number;
  file: string;
  cancelling: boolean;
}
export interface Dictation {
  /** Set while the speech models download; null otherwise. */
  download: DownloadView | null;
  cancelDownload: () => void;
  /** Set after a failed download, so the UI can offer Retry. */
  failed: boolean;
  listening: boolean;
  busy: boolean;
  /** True after stopping, until the more accurate transcript has replaced the live one. */
  refining: boolean;
  error: string | null;
  /** Latest microphone loudness, 0..1. A ref so the waveform can read it every frame without re-rendering. */
  level: MutableRefObject<number>;
  toggle: () => void;
}

function toBase64(pcm: Int16Array): string {
  const b = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Where to turn the microphone back on, for the message shown when access is refused. */
export const MIC_DENIED =
  'Microphone access is blocked. Turn it on in Windows Settings > Privacy & security > Microphone (allow microphone access, and let desktop apps use it), then try again.';
export const isMicDenied = (e: unknown): boolean => e instanceof DOMException && (e.name === 'NotAllowedError' || e.name === 'SecurityError');

export interface Mic {
  close: () => void;
}
/**
 * Opens the microphone, then calls `start` (which starts the recognizer; the mic is released if it throws), then streams
 * 16 kHz mono PCM to main. Asking for the mic first means a refused microphone never starts the recognizer.
 */
export async function openMic(voice: VoiceApi, start: () => Promise<void>, level?: MutableRefObject<number>): Promise<Mic> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
  try {
    await start();
  } catch (e) {
    stream.getTracks().forEach((t) => t.stop());
    throw e;
  }
  const ctx = new AudioContext({ sampleRate: 16000 });
  const node = ctx.createScriptProcessor(4096, 1, 1);
  node.onaudioprocess = (ev) => {
    const f = ev.inputBuffer.getChannelData(0);
    const pcm = new Int16Array(f.length);
    let e = 0;
    for (let i = 0; i < f.length; i++) {
      const v = Math.max(-1, Math.min(1, f[i] ?? 0));
      pcm[i] = v * 32767;
      e += v * v;
    }
    if (level) level.current = Math.min(1, Math.sqrt(e / Math.max(1, f.length)) * 6);
    void voice.audio({ pcm: toBase64(pcm) });
  };
  const src = ctx.createMediaStreamSource(stream);
  const mute = ctx.createGain();
  mute.gain.value = 0;
  src.connect(node);
  node.connect(mute).connect(ctx.destination);
  return {
    close() {
      if (level) level.current = 0;
      node.onaudioprocess = null;
      node.disconnect();
      stream.getTracks().forEach((t) => t.stop());
      void ctx.close();
    },
  };
}

/** The one consent question before the speech models are downloaded (shared by dictation and voice commands). */
export const modelConsentText = (bytes: number): string =>
  `Dictation runs on this computer. It needs a one-time download of about ${Math.round(bytes / 1e6)} MB of speech models (from huggingface.co, checked against fixed hashes). Nothing you say leaves the app. The accuracy model is NVIDIA Parakeet TDT 0.6B v2 (CC-BY-4.0, huggingface.co/nvidia/parakeet-tdt-0.6b-v2). Download now?`;

/**
 * Makes sure the speech models are on disk: asks first (nothing is downloaded without a yes), then downloads and waits.
 * Returns 'ready', 'declined' or 'cancelled'; throws with the reason when the download fails.
 */
export async function ensureSpeechModel(voice: VoiceApi, hooks: { onDownload: (d: DownloadView | null) => void; cancelled: () => boolean }): Promise<'ready' | 'declined' | 'cancelled'> {
  let st = await voice.status({});
  if (!st.ok) throw new Error(st.message);
  if (st.data.state !== 'missing' && st.data.state !== 'downloading') return 'ready';
  if (st.data.state === 'missing') {
    if (!(await confirmDialog(modelConsentText(st.data.downloadBytes), 'Download'))) return 'declined';
    hooks.onDownload({ received: 0, total: st.data.downloadBytes, file: '', cancelling: false });
    await voice.download({});
  }
  for (;;) {
    await new Promise((r) => setTimeout(r, 700));
    st = await voice.status({});
    if (!st.ok) throw new Error(st.message);
    if (st.data.state !== 'downloading') break;
  }
  hooks.onDownload(null);
  if (st.data.state === 'ready') return 'ready';
  if (hooks.cancelled()) return 'cancelled';
  throw new Error(st.data.error ?? 'Download did not finish');
}

/** `onText(kind, text)`: partial replaces the live fragment; final commits it. */
export function useDictation(voice: VoiceApi | undefined, events: OrbyteBridge['events'] | undefined, onText: (kind: 'partial' | 'final' | 'refined', text: string) => void): Dictation {
  const [listening, setListening] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refining, setRefining] = useState(false);
  const [download, setDownload] = useState<DownloadView | null>(null);
  const [failed, setFailed] = useState(false);
  const cancelling = useRef(false);
  const rig = useRef<Mic | null>(null);
  const level = useRef(0);
  const cb = useRef(onText);
  cb.current = onText;
  // The speech worker is shared and its events go to every listener, so each hook only acts on a session it started itself
  // (the task composer and the notepad can both be mounted; text dictated into one must never land in the other).
  const owns = useRef(false);

  useEffect(
    () =>
      events?.on('voice:progress', (p) => {
        if (!owns.current) return;
        if (p.state === 'downloading') setDownload({ received: p.received, total: p.total, file: p.file, cancelling: cancelling.current });
        else setDownload(null);
      }),
    [events],
  );

  useEffect(
    () =>
      events?.on('voice:text', (e) => {
        if (!owns.current) return;
        if (e.kind === 'refined' || e.kind === 'done') {
          setRefining(false);
          owns.current = false;
        }
        if (e.kind === 'notice') setError(e.text);
        else if (e.kind !== 'done') cb.current(e.kind, e.text);
      }),
    [events],
  );

  const release = useCallback(() => {
    const r = rig.current;
    rig.current = null;
    r?.close();
  }, []);

  const stop = useCallback(async () => {
    const was = rig.current !== null;
    release();
    setListening(false);
    if (was) {
      setRefining(true);
      setTimeout(() => {
        setRefining(false);
        owns.current = false;
      }, 120_000);
    }
    await voice?.stop({});
  }, [release, voice]);

  useEffect(() => () => void stop(), [stop]);

  const toggle = useCallback(async () => {
    if (!voice || busy) return;
    if (listening) return void (await stop());
    setBusy(true);
    setError(null);
    try {
      cancelling.current = false;
      setFailed(false);
      let model: Awaited<ReturnType<typeof ensureSpeechModel>>;
      try {
        model = await ensureSpeechModel(voice, { onDownload: setDownload, cancelled: () => cancelling.current });
      } catch (e) {
        setFailed(true);
        throw e;
      }
      if (model !== 'ready') return;
      rig.current = await openMic(
        voice,
        async () => {
          owns.current = true;
          const s = await voice.start({});
          if (!s.ok) {
            owns.current = false;
            throw new Error(s.message);
          }
        },
        level,
      );
      setListening(true);
    } catch (e) {
      owns.current = false;
      setDownload(null);
      release();
      setError(isMicDenied(e) ? MIC_DENIED : e instanceof Error ? e.message.slice(0, 160) : 'Dictation failed');
    } finally {
      setBusy(false);
    }
  }, [voice, busy, listening, stop, release]);

  const cancelDownload = useCallback(() => {
    cancelling.current = true;
    setDownload((d) => (d ? { ...d, cancelling: true } : d));
    void voice?.cancel({});
  }, [voice]);

  return { download, cancelDownload, failed, listening, busy, refining, error, level, toggle: () => void toggle() };
}
