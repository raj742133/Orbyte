// Image attachments for a task. The renderer sends already-decoded images (a video arrives as a handful of still frames);
// main checks what the bytes really are, saves them under <userData>/attachments/<run>/ and tells the CLI agent where to
// look. The agent views them with its own Read tool, so no provider API is involved and nothing is uploaded by Orbyte.
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, join, resolve, sep } from 'node:path';
import { AppError } from '../errors';
import type { z } from 'zod';
import type { TaskAttachment } from '../../shared/schemas/agent';

export type AttachmentInput = z.infer<typeof TaskAttachment>;

export const MAX_ATTACHMENTS = 12;
/** Decoded bytes across all of one message's attachments. */
export const MAX_ATTACHMENT_BYTES = 24 * 1024 * 1024;
/** Saved attachments older than this are removed when the app starts. */
export const ATTACHMENT_TTL_MS = 3 * 24 * 60 * 60 * 1000;

const EXT: Record<AttachmentInput['mime'], string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };

/** What the bytes actually are, from their magic numbers (the declared type is never trusted). */
export function sniffImage(b: Uint8Array): AttachmentInput['mime'] | null {
  if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length > 12 && String.fromCharCode(...b.subarray(0, 4)) === 'RIFF' && String.fromCharCode(...b.subarray(8, 12)) === 'WEBP') return 'image/webp';
  if (b.length > 6 && String.fromCharCode(...b.subarray(0, 4)) === 'GIF8') return 'image/gif';
  return null;
}

/** A file name that is safe on every platform: no separators, no leading dots, short. */
export function safeName(name: string): string {
  const base = basename(name.replace(/\\/g, '/')).replace(/[^A-Za-z0-9._ -]/g, '_').replace(/^\.+/, '').trim().slice(0, 60);
  return base || 'attachment';
}

export interface SavedAttachment {
  name: string;
  path: string;
  source?: string;
  at?: number;
}
export interface SavedSet {
  dir: string;
  files: SavedAttachment[];
}

/** Validates and writes the attachments into a fresh directory under `root`. Throws a VALIDATION error for anything that is not an image. */
export async function saveAttachments(root: string, items: readonly AttachmentInput[]): Promise<SavedSet> {
  if (items.length > MAX_ATTACHMENTS) throw new AppError('VALIDATION', `At most ${MAX_ATTACHMENTS} images per message`);
  const decoded: Array<{ item: AttachmentInput; bytes: Buffer; mime: AttachmentInput['mime'] }> = [];
  let total = 0;
  for (const item of items) {
    const bytes = Buffer.from(item.data, 'base64');
    total += bytes.length;
    if (total > MAX_ATTACHMENT_BYTES) throw new AppError('TOO_LARGE', 'The attachments are too large (24 MB limit). Use smaller images or a shorter video.');
    const mime = sniffImage(bytes);
    if (!mime) throw new AppError('VALIDATION', `"${safeName(item.name)}" is not a PNG, JPEG, WebP or GIF image`);
    decoded.push({ item, bytes, mime });
  }
  const dir = join(root, randomUUID());
  await mkdir(dir, { recursive: true });
  const files: SavedAttachment[] = [];
  let n = 0;
  for (const { item, bytes, mime } of decoded) {
    n += 1;
    const stem = safeName(item.name).replace(/\.[A-Za-z0-9]{1,5}$/, '') || 'attachment';
    const path = join(dir, `${String(n).padStart(2, '0')}-${stem}.${EXT[mime]}`);
    await writeFile(path, bytes);
    files.push({ name: safeName(item.name), path, ...(item.source ? { source: safeName(item.source) } : {}), ...(item.at !== undefined ? { at: item.at } : {}) });
  }
  return { dir, files };
}

/** Context lines that tell the agent what was attached and how to look at it. Video frames are grouped in time order. */
export function attachmentLines(files: readonly SavedAttachment[], opts: { earlier?: boolean } = {}): string[] {
  const lead = opts.earlier ? 'Earlier, the user attached' : 'The user attached';
  const stills = files.filter((f) => !f.source);
  const videos = new Map<string, SavedAttachment[]>();
  for (const f of files) if (f.source) videos.set(f.source, [...(videos.get(f.source) ?? []), f]);
  const out: string[] = [];
  if (stills.length) {
    out.push(`${lead} ${stills.length} image${stills.length === 1 ? '' : 's'}. Look at ${stills.length === 1 ? 'it' : 'each one'} with the Read tool before you answer (Read shows the picture itself): ${stills.map((f) => `${f.path} (${f.name})`).join('; ')}`);
  }
  for (const [src, fr] of videos) {
    const times = fr.map((f) => (f.at !== undefined ? `${f.at.toFixed(1)}s` : '?')).join(', ');
    out.push(
      `${lead} a video, "${src}". You cannot play video, so ${fr.length} still frames were taken from it in time order (at ${times}). Look at them with the Read tool and describe what changes between them; the soundtrack is not available. Frames: ${fr.map((f) => f.path).join('; ')}`,
    );
  }
  return out;
}

/** True when `p` is inside `root` (used before an earlier attachment directory is handed to a CLI). */
export function insideRoot(root: string, p: string): boolean {
  const r = resolve(root) + sep;
  return resolve(p).startsWith(r);
}

/** Removes saved attachment directories that are older than `ttl`. Best-effort. */
export async function purgeAttachments(root: string, ttl = ATTACHMENT_TTL_MS, now = Date.now()): Promise<number> {
  let removed = 0;
  let names: string[] = [];
  try {
    names = await readdir(root);
  } catch {
    return 0;
  }
  for (const n of names) {
    const p = join(root, n);
    try {
      const s = await stat(p);
      if (now - s.mtimeMs > ttl) {
        await rm(p, { recursive: true, force: true });
        removed += 1;
      }
    } catch {
      /* skipped */
    }
  }
  return removed;
}
