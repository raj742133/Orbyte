import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createVoice, type VoiceWorker } from '../../src/main/voice';
import { downloadModels, MODEL_FILES, type ModelFile } from '../../src/main/voice-models';

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'orbyte-voice-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const body = Buffer.from('hello model');
const file: ModelFile = { name: 'm.bin', size: body.length, sha256: createHash('sha256').update(body).digest('hex') };
const reply = (b: Buffer, status = 200) => (async () => new Response(new Uint8Array(b), { status })) as unknown as typeof fetch;

describe('voice models', () => {
  it('pins the Whisper files by revision, size and hash, from their own repo', async () => {
    const w = MODEL_FILES.filter((f) => f.name.startsWith('small.en-'));
    expect(w).toHaveLength(3);
    for (const f of w) {
      expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(f.repo).toMatch(/sherpa-onnx-whisper-small\.en\/resolve\/[0-9a-f]{40}\/$/);
    }
    const urls: string[] = [];
    const d = tmp();
    const f2: ModelFile = { ...file, repo: 'https://w/' };
    await downloadModels(d, () => undefined, (async (u: string) => (urls.push(u), new Response(new Uint8Array(body)))) as unknown as typeof fetch, undefined, [f2]);
    expect(urls).toEqual(['https://w/m.bin']);
  });

  it('keeps a file only when size and SHA-256 match', async () => {
    const d = tmp();
    const seen: number[] = [];
    await downloadModels(d, (n) => seen.push(n), reply(body), 'https://x/', [file]);
    expect(readFileSync(join(d, 'm.bin'))).toEqual(body);
    expect(seen.reduce((a, b) => a + b, 0)).toBe(body.length);
  });

  it('deletes a file with the right size but the wrong hash, and reports it', async () => {
    const d = tmp();
    await expect(downloadModels(d, () => undefined, reply(Buffer.from('HELLO MODEL')), 'https://x/', [file])).rejects.toThrow(/integrity/);
    expect(existsSync(join(d, 'm.bin'))).toBe(false);
    expect(existsSync(join(d, 'm.bin.part'))).toBe(false);
  });

  it('rejects an HTTP error and an oversized body', async () => {
    const d = tmp();
    await expect(downloadModels(d, () => undefined, reply(body, 404), 'https://x/', [file])).rejects.toThrow(/404/);
    await expect(downloadModels(d, () => undefined, reply(Buffer.concat([body, body])), 'https://x/', [file])).rejects.toThrow();
    expect(existsSync(join(d, 'm.bin'))).toBe(false);
  });
});

function fakeWorker() {
  const sent: any[] = [];
  const handlers: Record<string, (m?: any) => void> = {};
  let killed = false;
  const w: VoiceWorker = {
    postMessage: (m) => void sent.push(m),
    on: (e: string, cb: (m?: any) => void) => void (handlers[e] = cb),
    kill: () => void (killed = true),
  } as VoiceWorker;
  return { w, sent, handlers, killed: () => killed };
}

describe('voice manager', () => {
  it('refuses to start without models and reports missing', () => {
    const v = createVoice({ dir: 'x', present: () => false, spawnWorker: () => fakeWorker().w, emit: () => undefined });
    expect(v.status().state).toBe('missing');
    expect(() => v.start()).toThrow(/not downloaded/);
  });

  it('converts PCM to floats, relays text, and shuts the worker down on stop', () => {
    const f = fakeWorker();
    const texts: unknown[] = [];
    const v = createVoice({ dir: 'x', present: () => true, spawnWorker: () => f.w, emit: (t) => texts.push(t) });
    expect(v.start().state).toBe('listening');
    expect(f.sent[0]).toEqual({ type: 'start', dir: 'x' });
    const pcm = Buffer.alloc(4);
    pcm.writeInt16LE(16384, 0);
    pcm.writeInt16LE(-32768, 2);
    v.audio(pcm.toString('base64'));
    expect([...f.sent[1].samples]).toEqual([0.5, -1]);
    f.handlers['message']!({ type: 'text', kind: 'partial', text: 'hi' });
    expect(texts).toEqual([{ kind: 'partial', text: 'hi' }]);
    expect(v.stop().state).toBe('ready');
    expect(f.sent.at(-1)).toEqual({ type: 'stop' });
    v.audio(pcm.toString('base64'));
    expect(f.sent.filter((m) => m.type === 'pcm')).toHaveLength(1);
    v.dispose();
    expect(f.killed()).toBe(true);
  });

  it('relays the refined transcript and exits the worker when it reports stopped', () => {
    const f = fakeWorker();
    const texts: unknown[] = [];
    const v = createVoice({ dir: 'x', present: () => true, spawnWorker: () => f.w, emit: (t) => texts.push(t) });
    v.start();
    v.stop();
    expect(f.killed()).toBe(false);
    f.handlers['message']!({ type: 'text', kind: 'refined', text: 'Hello, world.' });
    f.handlers['message']!({ type: 'text', kind: 'done', text: '' });
    f.handlers['message']!({ type: 'stopped' });
    expect(texts).toEqual([{ kind: 'refined', text: 'Hello, world.' }, { kind: 'done', text: '' }]);
    expect(f.killed()).toBe(true);
  });

  it('surfaces a worker error and stops listening', () => {
    const f = fakeWorker();
    const v = createVoice({ dir: 'x', present: () => true, spawnWorker: () => f.w, emit: () => undefined });
    v.start();
    f.handlers['message']!({ type: 'error', message: 'boom' });
    const s = v.status();
    expect(s.state).toBe('ready');
    expect(s.error).toBe('boom');
    expect(f.killed()).toBe(true);
  });
});
