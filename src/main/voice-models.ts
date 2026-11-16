// Speech models for on-device dictation. Pinned by revision, size and SHA-256; downloaded only after the user asks (rule 14),
// only from this one host, into the app's own data folder. A file that fails its hash is deleted, never used.
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { AppError } from './errors';

const REPO = 'https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-en-20M-2023-02-17/resolve/d42f2d9f7ca24806fb667456a18a9f1b60f70d16/';
export interface ModelFile { name: string; size: number; sha256: string; /** Base URL when different from the streaming repo. */ repo?: string }
// Whisper small.en (int8), used for the accuracy re-pass when dictation stops. Revision-pinned like the streaming files.
const WHISPER = 'https://huggingface.co/csukuangfj/sherpa-onnx-whisper-small.en/resolve/d9533f69affd85061aee349af7fea5cb2996dbbe/';
export const MODEL_FILES: readonly ModelFile[] = [
  { name: 'encoder-epoch-99-avg-1.int8.onnx', size: 42845182, sha256: '3810755ce7c3ab26b42a8bcf39d191308fa27fb0f53358823ba46141d03b7eb3' },
  { name: 'decoder-epoch-99-avg-1.int8.onnx', size: 539499, sha256: '21e2a2acd961b3ac72f55be2f10f1a285e1b0b0ba010d7c0b6eab141411b163c' },
  { name: 'joiner-epoch-99-avg-1.int8.onnx', size: 259572, sha256: 'e085d73b593cf9b0707f370dbd656d58327d3fe36d80d849202ef81df02cb01e' },
  { name: 'tokens.txt', size: 5048, sha256: '49e3c2646595fd907228b3c6787069658f67b17377c60aeb8619c4551b2316fb' },
  { name: 'small.en-encoder.int8.onnx', size: 112442483, sha256: '8bdac288f369aa94ee2194059238c465ed82ea9d47ee8fa4a8c0a891873e462f', repo: WHISPER },
  { name: 'small.en-decoder.int8.onnx', size: 262223042, sha256: '710ccf890e10f3faa15f51ec346081a2723c9f3adb6e4da81c6573a5a6f877fb', repo: WHISPER },
  { name: 'small.en-tokens.txt', size: 835554, sha256: '306cd27f03c1a714eca7108e03d66b7dc042abe8c258b44c199a7ed9838dd930', repo: WHISPER },
];
export const MODEL_BYTES = MODEL_FILES.reduce((n, f) => n + f.size, 0);

export function modelsPresent(dir: string): boolean {
  return MODEL_FILES.every((f) => {
    try {
      return statSync(join(dir, f.name)).size === f.size;
    } catch {
      return false;
    }
  });
}

/** Downloads missing files; each is hashed while streaming and moved into place only if it matches. */
export async function downloadModels(
  dir: string,
  onBytes: (n: number, file: string, fileReceived: number, fileTotal: number) => void,
  fetchFn: typeof fetch = fetch,
  base = REPO,
  files: readonly ModelFile[] = MODEL_FILES,
  signal?: AbortSignal,
): Promise<void> {
  mkdirSync(dir, { recursive: true });
  for (const f of files) {
    const dest = join(dir, f.name);
    if (existsSync(dest) && statSync(dest).size === f.size) {
      onBytes(f.size, f.name, f.size, f.size);
      continue;
    }
    const res = await fetchFn((f.repo && base === REPO ? f.repo : base) + f.name, { redirect: 'follow', signal });
    if (!res.ok || !res.body) throw new AppError('PROVIDER_FAILED', `Model download failed (${res.status})`);
    const tmp = `${dest}.part`;
    const hash = createHash('sha256');
    let got = 0;
    const src = Readable.fromWeb(res.body as never);
    src.on('data', (c: Buffer) => {
      got += c.length;
      if (got > f.size) src.destroy(new AppError('PROVIDER_FAILED', 'Model file is larger than expected'));
      hash.update(c);
      onBytes(c.length, f.name, got, f.size);
    });
    try {
      await pipeline(src, createWriteStream(tmp), { signal });
      if (got !== f.size || hash.digest('hex') !== f.sha256) throw new AppError('PROVIDER_FAILED', `Model file ${f.name} failed its integrity check`);
      renameSync(tmp, dest);
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
  }
}
