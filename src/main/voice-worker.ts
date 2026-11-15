// Utility-process entry: runs the sherpa-onnx streaming recognizer off the main thread. int8 model, one thread (R24).
// Messages in: {type:'start', dir} | {type:'pcm', samples: Float32Array} | {type:'stop'}. Out: ready | text | stopped | error.
import { createRequire } from 'node:module';
import { join } from 'node:path';

const port = (process as unknown as { parentPort: { on(e: 'message', cb: (m: { data: any }) => void): void; postMessage(m: unknown): void } }).parentPort;
const nodeRequire = createRequire(__filename);
let recognizer: any = null;
let stream: any = null;
let last = '';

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
      stream.acceptWaveform({ sampleRate: 16000, samples: data.samples as Float32Array });
      pump();
    } else if (data.type === 'stop' && recognizer) {
      stream.acceptWaveform({ sampleRate: 16000, samples: new Float32Array(8000) });
      stream.inputFinished();
      while (recognizer.isReady(stream)) recognizer.decode(stream);
      const text = String(recognizer.getResult(stream).text ?? '').trim().toLowerCase();
      if (text) port.postMessage({ type: 'text', kind: 'final', text });
      port.postMessage({ type: 'stopped' });
    }
  } catch (e) {
    port.postMessage({ type: 'error', message: e instanceof Error ? e.message.slice(0, 200) : 'recognizer error' });
  }
});
