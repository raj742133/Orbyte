// E2E-only stand-in for the speech worker (voice-worker.ts): no models, no audio decoding. It speaks a fixed utterance a
// word at a time as audio chunks arrive (partial), then the whole utterance on stop (final), then done/stopped, the same
// messages the real worker sends. index.ts uses it only in unpackaged builds with ORBYTE_E2E_FAKE_SPEECH set.
import type { VoiceWorker } from './voice';

export function fakeSpeechWorker(utterance: string): VoiceWorker {
  const words = utterance.trim().split(/\s+/).filter(Boolean);
  const listeners: { message: Array<(m: unknown) => void>; exit: Array<() => void> } = { message: [], exit: [] };
  let chunks = 0;
  let alive = true;
  const post = (m: unknown) => setTimeout(() => alive && listeners.message.forEach((cb) => cb(m)), 0);
  return {
    postMessage(m: unknown) {
      const type = (m as { type?: string }).type;
      if (type === 'start') post({ type: 'ready' });
      else if (type === 'pcm') {
        chunks++;
        const n = Math.min(words.length, Math.ceil(chunks / 2));
        if (chunks % 2 === 1 && n > 0) post({ type: 'text', kind: 'partial', text: words.slice(0, n).join(' ') });
      } else if (type === 'stop') {
        if (words.length) post({ type: 'text', kind: 'final', text: words.join(' ') });
        post({ type: 'text', kind: 'done', text: '' });
        post({ type: 'stopped' });
      }
    },
    on(event: 'message' | 'exit', cb: (m: never) => void) {
      if (event === 'message') listeners.message.push(cb as (m: unknown) => void);
      else listeners.exit.push(cb as () => void);
    },
    kill() {
      alive = false;
    },
  } as VoiceWorker;
}
