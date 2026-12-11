// Utility-process entry: runs NVIDIA Parakeet (sherpa-onnx, int8) off the main thread for live dictation (R24: kept to a few threads).
// Parakeet is an offline model, so speech is cut into utterances by a simple energy gate; the open utterance is re-decoded about
// every 0.8 s of new speech (partial) and decoded once more when a pause ends it (final).
// Messages in: {type:'start', dir} | {type:'pcm', samples: Float32Array} | {type:'stop'}. Out: ready | text | stopped | error.
import { createRequire } from 'node:module';
import { join } from 'node:path';

const port = (process as unknown as { parentPort: { on(e: 'message', cb: (m: { data: any }) => void): void; postMessage(m: unknown): void } }).parentPort;
const nodeRequire = createRequire(__filename);
const RATE = 16000;
const PREROLL = RATE * 0.3; // audio kept from just before speech starts
const PAUSE = RATE * 0.7; // silence that ends an utterance
const REDECODE = RATE * 0.8; // new speech between partial decodes
const MAX_SEG = RATE * 25; // an utterance is cut here so one decode stays bounded
let recognizer: any = null;
let pre: Float32Array[] = [];
let preLen = 0;
let seg: Float32Array[] = [];
let segLen = 0;
let speaking = false;
let silence = 0;
let sinceDecode = 0;
let last = '';
let noise = 0.003;

function decode(parts: Float32Array[], len: number): string {
  const all = new Float32Array(len);
  let o = 0;
  for (const c of parts) {
    all.set(c, o);
    o += c.length;
  }
  const s = recognizer.createStream();
  s.acceptWaveform({ sampleRate: RATE, samples: all });
  recognizer.decode(s);
  return String(recognizer.getResult(s).text ?? '').trim();
}

function finish() {
  if (segLen >= RATE * 0.2) {
    const t = decode(seg, segLen);
    if (t) port.postMessage({ type: 'text', kind: 'final', text: t });
  }
  seg = [];
  segLen = 0;
  speaking = false;
  silence = 0;
  sinceDecode = 0;
  last = '';
}

function feed(x: Float32Array) {
  let e = 0;
  for (let i = 0; i < x.length; i++) e += x[i]! * x[i]!;
  const rms = Math.sqrt(e / Math.max(1, x.length));
  const voiced = rms > Math.max(0.012, noise * 3);
  if (!voiced && !speaking) noise = noise * 0.95 + rms * 0.05;
  if (voiced && !speaking) {
    speaking = true;
    seg = [...pre];
    segLen = preLen;
    pre = [];
    preLen = 0;
  }
  if (!speaking) {
    pre.push(x);
    preLen += x.length;
    while (preLen - pre[0]!.length >= PREROLL) preLen -= pre.shift()!.length;
    return;
  }
  seg.push(x);
  segLen += x.length;
  silence = voiced ? 0 : silence + x.length;
  if (voiced) sinceDecode += x.length;
  if (silence >= PAUSE || segLen >= MAX_SEG) return finish();
  if (sinceDecode >= REDECODE) {
    sinceDecode = 0;
    const t = decode(seg, segLen);
    if (t && t !== last) {
      last = t;
      port.postMessage({ type: 'text', kind: 'partial', text: t });
    }
  }
}

port.on('message', ({ data }) => {
  try {
    if (data.type === 'start') {
      const sherpa = nodeRequire('sherpa-onnx-node');
      const d = data.dir as string;
      recognizer = new sherpa.OfflineRecognizer({
        featConfig: { sampleRate: RATE, featureDim: 80 },
        modelConfig: { transducer: { encoder: join(d, 'parakeet-encoder.int8.onnx'), decoder: join(d, 'parakeet-decoder.int8.onnx'), joiner: join(d, 'parakeet-joiner.int8.onnx') }, tokens: join(d, 'parakeet-tokens.txt'), modelType: 'nemo_transducer', numThreads: 3, provider: 'cpu' },
      });
      pre = [];
      preLen = 0;
      seg = [];
      segLen = 0;
      speaking = false;
      silence = 0;
      sinceDecode = 0;
      last = '';
      port.postMessage({ type: 'ready' });
    } else if (data.type === 'pcm' && recognizer) {
      feed(data.samples as Float32Array);
    } else if (data.type === 'stop' && recognizer) {
      if (speaking) finish();
      recognizer = null;
      pre = [];
      seg = [];
      port.postMessage({ type: 'text', kind: 'done', text: '' });
      port.postMessage({ type: 'stopped' });
    }
  } catch (e) {
    port.postMessage({ type: 'error', message: e instanceof Error ? e.message.slice(0, 200) : 'recognizer error' });
  }
});
