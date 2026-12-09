import { readdir, readFile, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { attachmentLines, insideRoot, purgeAttachments, safeName, saveAttachments, sniffImage, type AttachmentInput } from '../../src/main/agent/attachments';
import { TaskRunRequest } from '../../src/shared/schemas/agent';
import { makeTempDir } from '../fixtures/temp-dirs';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]);
const item = (b: Buffer, name = 'shot.png', extra: Partial<AttachmentInput> = {}): AttachmentInput => ({ name, mime: 'image/png', data: b.toString('base64'), ...extra });

let root: string;
beforeEach(async () => {
  root = makeTempDir(join(tmpdir(), 'orbyte-att-'));
});
afterEach(() => rm(root, { recursive: true, force: true }));

describe('sniffImage', () => {
  it('recognises real images and refuses everything else', () => {
    expect(sniffImage(PNG)).toBe('image/png');
    expect(sniffImage(JPG)).toBe('image/jpeg');
    expect(sniffImage(Buffer.from('RIFF\0\0\0\0WEBPVP8 '))).toBe('image/webp');
    expect(sniffImage(Buffer.from('GIF89a....'))).toBe('image/gif');
    expect(sniffImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBeNull();
    expect(sniffImage(Buffer.from('MZ\x90\0 not an image at all'))).toBeNull();
    expect(sniffImage(Buffer.alloc(0))).toBeNull();
  });
});

describe('safeName', () => {
  it('strips paths, odd characters and leading dots', () => {
    expect(safeName('..\\..\\evil/../a b.png')).toBe('a b.png');
    expect(safeName('.hidden')).toBe('hidden');
    expect(safeName('a*?"<>|.png')).toBe('a______.png');
    expect(safeName('')).toBe('attachment');
    expect(safeName('a'.repeat(200)).length).toBe(60);
  });
});

describe('saveAttachments', () => {
  it('writes each image with the type its bytes have, not the declared one', async () => {
    const r = await saveAttachments(root, [item(JPG, 'photo.png'), item(PNG, '../up.png')]);
    expect(r.files.map((f) => f.path.split(/[\\/]/).pop())).toEqual(['01-photo.jpg', '02-up.png']);
    expect((await readFile(r.files[0]!.path)).equals(JPG)).toBe(true);
    expect(insideRoot(root, r.files[1]!.path)).toBe(true);
  });
  it('rejects a file that is not an image, and writes nothing', async () => {
    await expect(saveAttachments(root, [item(PNG), item(Buffer.from('#!/bin/sh\nrm -rf /'), 'run.png')])).rejects.toMatchObject({ code: 'VALIDATION' });
    expect(await readdir(root)).toEqual([]);
  });
  it('rejects too many images and too many bytes', async () => {
    await expect(saveAttachments(root, Array.from({ length: 13 }, () => item(PNG)))).rejects.toMatchObject({ code: 'VALIDATION' });
    const big = Buffer.concat([PNG, Buffer.alloc(13 * 1024 * 1024)]);
    await expect(saveAttachments(root, [item(big), item(big)])).rejects.toMatchObject({ code: 'TOO_LARGE' });
  });
  it('keeps the video source and time of a frame', async () => {
    const r = await saveAttachments(root, [item(JPG, 'clip.mp4 @1.5s.jpg', { source: 'clip.mp4', at: 1.5 })]);
    expect(r.files[0]).toMatchObject({ source: 'clip.mp4', at: 1.5 });
  });
});

describe('attachmentLines', () => {
  it('tells the agent to Read still images', () => {
    const [l] = attachmentLines([{ name: 'a.png', path: '/x/01-a.png' }]);
    expect(l).toContain('1 image.');
    expect(l).toContain('Read tool');
    expect(l).toContain('/x/01-a.png');
  });
  it('describes a video as frames in time order, with no sound', () => {
    const l = attachmentLines([
      { name: 'f1', path: '/x/1.jpg', source: 'demo.mp4', at: 0.5 },
      { name: 'f2', path: '/x/2.jpg', source: 'demo.mp4', at: 4 },
    ]);
    expect(l).toHaveLength(1);
    expect(l[0]).toContain('"demo.mp4"');
    expect(l[0]).toContain('2 still frames');
    expect(l[0]).toContain('0.5s, 4.0s');
    expect(l[0]).toContain('soundtrack is not available');
  });
  it('words earlier attachments differently', () => {
    expect(attachmentLines([{ name: 'a.png', path: '/x/a.png' }], { earlier: true })[0]).toMatch(/^Earlier, the user attached/);
  });
});

describe('purgeAttachments', () => {
  it('removes only directories older than the limit', async () => {
    const a = await saveAttachments(root, [item(PNG)]);
    const b = await saveAttachments(root, [item(PNG)]);
    const old = new Date(Date.now() - 10 * 24 * 3600 * 1000);
    await utimes(a.dir, old, old);
    expect(await purgeAttachments(root)).toBe(1);
    expect(await readdir(root)).toEqual([b.dir.split(/[\\/]/).pop()]);
    expect(await purgeAttachments(join(root, 'missing'))).toBe(0);
  });
});

describe('TaskRunRequest attachments', () => {
  const base = { providerId: '11111111-1111-4111-8111-111111111111', prompt: 'look' };
  it('accepts a small image and refuses bad shapes', () => {
    const good = { name: 'a.png', mime: 'image/png', data: PNG.toString('base64') };
    expect(TaskRunRequest.safeParse({ ...base, attachments: [good] }).success).toBe(true);
    expect(TaskRunRequest.safeParse({ ...base, attachments: [{ ...good, mime: 'image/svg+xml' }] }).success).toBe(false);
    expect(TaskRunRequest.safeParse({ ...base, attachments: [{ ...good, data: 'data:image/png;base64,AAAA' }] }).success).toBe(false);
    expect(TaskRunRequest.safeParse({ ...base, attachments: [{ ...good, path: '/etc/passwd' }] }).success).toBe(false);
    expect(TaskRunRequest.safeParse({ ...base, attachments: Array.from({ length: 13 }, () => good) }).success).toBe(false);
  });
});
