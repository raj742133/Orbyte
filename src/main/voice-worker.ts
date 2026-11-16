// Utility-process entry: runs the sherpa-onnx streaming recognizer off the main thread. int8 model, one thread (R24).
// Messages in: {type:'start', dir} | {type:'pcm', samples: Float32Array} | {type:'stop'}. Out: ready | text | stopped | error.
import { createRequire } from 'node:module';
import { join } from 'node:path';

const port = (process as unknown as { parentPort: { on(e: 'message', cb: (m: { data: any }) => void): void; postMessage(m: unknown): void } }).parentPort;
const nodeRequire = createRequire(__filename);
let recognizer: any = null;
let stream: any = null;
let last = '';
let modelDir = '';
// Audio of this dictation, kept in memory only, for the Parakeet re-pass on stop (capped at 5 minutes).
const MAX_SAMPLES = 16000 * 300;
const SEGMENT = 16000 * 25; // decoded in pieces to bound memory
let chunks: Float32Array[] = [];
let total = 0;
let capped = false;

/** Loads Parakeet only now, transcribes the captured audio in 25 s pieces, and lets it go with the process. */
function refine(): string {
  const sherpa = nodeRequire('sherpa-onnx-node');
  const all = new Float32Array(total);
  let o = 0;
  for (const c of chunks) {
    all.set(c, o);
    o += c.length;
  }
  const wr = new sherpa.OfflineRecognizer({
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: { transducer: { encoder: join(modelDir, 'parakeet-encoder.int8.onnx'), decoder: join(modelDir, 'parakeet-decoder.int8.onnx'), joiner: join(modelDir, 'parakeet-joiner.int8.onnx') }, tokens: join(modelDir, 'parakeet-tokens.txt'), modelType: 'nemo_transducer', numThreads: 2, provider: 'cpu' },
  });
  const parts: string[] = [];
  for (let i = 0; i < all.length; i += SEGMENT) {
    const s = wr.createStream();
    s.acceptWaveform({ sampleRate: 16000, samples: all.subarray(i, i + SEGMENT) });
    wr.decode(s);
    const t = String(wr.getResult(s).text ?? '').trim();
    if (t) parts.push(t);
  }
  return parts.join(' ');
}

function pump() {
  while (recognizer.isReady(stream)) recognizer.decode(stream);
  const text = String(recognizer.getResult(stream).text ?? '').trim().toLowerCase();
  if (recognizer.isEndpoint(stream)) {
    if (text) port.postMessage({ type: 'text', kind: 'final', text });
    recognizer.reset(stream);
    last = '';
  } else if (text !== last) {
    last = text;
    port.postMessage({ type: 'text', kind: 'partial', text });
  }
}

port.on('message', ({ data }) => {
  try {
    if (data.type === 'start') {
      const sherpa = nodeRequire('sherpa-onnx-node');
      const d = data.dir as string;
      modelDir = d;
      chunks = [];
      total = 0;
      capped = false;
      recognizer = new sherpa.OnlineRecognizer({
        featConfig: { sampleRate: 16000, featureDim: 80 },
        modelConfig: {
          transducer: { encoder: join(d, 'encoder-epoch-99-avg-1.int8.onnx'), decoder: join(d, 'decoder-epoch-99-avg-1.int8.onnx'), joiner: join(d, 'joiner-epoch-99-avg-1.int8.onnx') },
          tokens: join(d, 'tokens.txt'),
          numThreads: 1,
          provider: 'cpu',
        },
        decodingMethod: 'greedy_search',
        enableEndpoint: true,
      });
      stream = recognizer.createStream();
      port.postMessage({ type: 'ready' });
    } else if (data.type === 'pcm' && recognizer) {
      if (total < MAX_SAMPLES) {
        chunks.push(data.samples as Float32Array);
        total += (data.samples as Float32Array).length;
      } else capped = true;
      stream.acceptWaveform({ sampleRate: 16000, samples: data.samples as Float32Array });
      pump();
    } else if (data.type === 'stop' && recognizer) {
      stream.acceptWaveform({ sampleRate: 16000, samples: new Float32Array(8000) });
      stream.inputFinished();
      while (recognizer.isReady(stream)) recognizer.decode(stream);
      const text = String(recognizer.getResult(stream).text ?? '').trim().toLowerCase();
      if (text) port.postMessage({ type: 'text', kind: 'final', text });
      recognizer = null;
      stream = null;
      if (capped) {
        // The re-pass would only cover the first 5 minutes and replace the whole live text, so keep the live text instead.
        port.postMessage({ type: 'text', kind: 'notice', text: 'Dictation ran past 5 minutes, so the live transcript was kept without the accuracy pass.' });
      } else if (total >= 8000) {
        try {
          const refined = refine();
          if (refined) port.postMessage({ type: 'text', kind: 'refined', text: refined });
        } catch {
          /* the live text stays; the re-pass is best effort */
        }
      }
      chunks = [];
      total = 0;
      capped = false;
      port.postMessage({ type: 'text', kind: 'done', text: '' });
      port.postMessage({ type: 'stopped' });
    }
  } catch (e) {
    port.postMessage({ type: 'error', message: e instanceof Error ? e.message.slice(0, 200) : 'recognizer error' });
  }
});
