// Safe, in-memory reader for a GitHub commit tarball (.tar.gz). Nothing is written to disk here and nothing is executed.
// The archive is untrusted (SECURITY R12): links, traversal, odd entry types, oversized content and bombs are refused.
import { gunzipSync } from 'node:zlib';
import { AppError } from '../errors';

export interface ArchiveLimits {
  maxUnpackedBytes: number;
  maxEntries: number;
  maxFileBytes: number;
  maxPathChars: number;
}

export const DEFAULT_LIMITS: ArchiveLimits = { maxUnpackedBytes: 50 * 1024 * 1024, maxEntries: 2000, maxFileBytes: 2 * 1024 * 1024, maxPathChars: 240 };

export interface ArchiveFile {
  /** Forward-slash relative path with the archive's top-level folder removed. */
  path: string;
  data: Buffer;
}

export interface Archive {
  files: ArchiveFile[];
  /** Commit SHA from the pax global header GitHub writes, when present. */
  commit: string | null;
  hasSubmodules: boolean;
  /** Files over the per-file limit (images, videos). They are left out of the install, not run or stored. */
  skipped: string[];
}

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/** Validates one archive path. Returns the normalised relative path, or throws. */
export function safeRelPath(raw: string, maxChars = DEFAULT_LIMITS.maxPathChars): string {
  const bad = (why: string): never => {
    throw new AppError('PATH_REJECTED', `The archive has an unsafe path (${why}).`);
  };
  if (!raw || raw.length > maxChars) bad('empty or too long');
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(raw)) bad('control character');
  if (raw.includes('\\')) bad('backslash');
  if (raw.startsWith('/')) bad('absolute');
  if (raw.includes(':')) bad('drive or stream');
  const segs = raw.replace(/\/+$/, '').split('/');
  for (const s of segs) {
    if (s === '' || s === '.' || s === '..') bad('dot segment');
    if (/[. ]$/.test(s)) bad('trailing dot or space');
    if (/[<>"|?*]/.test(s)) bad('reserved character');
    if (RESERVED.test(s)) bad('reserved name');
    if (s.toLowerCase() === '.git') bad('.git folder');
  }
  return segs.join('/');
}

const str = (b: Buffer, from: number, len: number) => {
  const s = b.subarray(from, from + len);
  const end = s.indexOf(0);
  return s.subarray(0, end === -1 ? len : end).toString('utf8');
};

function octal(b: Buffer, from: number, len: number): number {
  if (b[from]! & 0x80) throw new AppError('VALIDATION', 'The archive uses an unsupported size encoding.');
  const t = str(b, from, len).trim();
  if (t && !/^[0-7]+$/.test(t)) throw new AppError('VALIDATION', 'The archive has a corrupt header.');
  return t ? parseInt(t, 8) : 0;
}

/** pax records: "<len> key=value\n". */
function pax(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < data.length) {
    const sp = data.indexOf(0x20, i);
    if (sp === -1) break;
    const len = Number(data.subarray(i, sp).toString('ascii'));
    if (!Number.isInteger(len) || len <= 0 || i + len > data.length) break;
    const rec = data.subarray(sp + 1, i + len - 1).toString('utf8');
    const eq = rec.indexOf('=');
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    i += len;
  }
  return out;
}

export function readTarGz(gz: Buffer, limits: ArchiveLimits = DEFAULT_LIMITS): Archive {
  let tar: Buffer;
  try {
    tar = gunzipSync(gz, { maxOutputLength: limits.maxUnpackedBytes });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ERR_BUFFER_TOO_LARGE') throw new AppError('TOO_LARGE', 'The archive unpacks to more than the allowed size.');
    throw new AppError('VALIDATION', 'The download is not a valid gzip archive.');
  }

  const files: ArchiveFile[] = [];
  const seen = new Set<string>();
  let commit: string | null = null;
  let hasSubmodules = false;
  const skipped: string[] = [];
  let entries = 0;
  let longName: string | null = null;
  let paxPath: string | null = null;

  for (let off = 0; off + 512 <= tar.length; ) {
    const h = tar.subarray(off, off + 512);
    if (h.every((x) => x === 0)) break;
    const size = octal(h, 124, 12);
    const type = String.fromCharCode(h[156]! || 0x30);
    const dataStart = off + 512;
    if (dataStart + size > tar.length) throw new AppError('VALIDATION', 'The archive is truncated.');
    const data = tar.subarray(dataStart, dataStart + size);
    off = dataStart + Math.ceil(size / 512) * 512;
    if (++entries > limits.maxEntries * 2) throw new AppError('TOO_LARGE', 'The archive has too many entries.');

    if (type === 'g') {
      const c = pax(data)['comment'];
      if (c && /^[0-9a-f]{40}$/.test(c)) commit = c;
      continue;
    }
    if (type === 'x') {
      const p = pax(data);
      if (p['linkpath'] !== undefined) throw new AppError('VALIDATION', 'The archive contains a link, which is not allowed.');
      paxPath = p['path'] ?? null;
      continue;
    }
    if (type === 'L') {
      longName = str(data, 0, data.length);
      continue;
    }

    const prefix = str(h, 257, 6) === 'ustar' ? str(h, 345, 155) : '';
    const rawName: string = paxPath ?? longName ?? (prefix ? `${prefix}/${str(h, 0, 100)}` : str(h, 0, 100));
    paxPath = null;
    longName = null;

    if (type === '1' || type === '2') throw new AppError('VALIDATION', 'The archive contains a link, which is not allowed.');
    if (type !== '0' && type !== '5') throw new AppError('VALIDATION', 'The archive contains an entry type that is not allowed.');

    // GitHub puts everything under one top-level folder; it is validated, then dropped.
    const full = safeRelPath(rawName, limits.maxPathChars + 120);
    const cut = full.indexOf('/');
    if (cut === -1) {
      if (type === '5') continue; // the top-level folder itself
      throw new AppError('VALIDATION', 'The archive does not have the expected top-level folder.');
    }
    const path = safeRelPath(full.slice(cut + 1), limits.maxPathChars);
    if (type === '5') continue;

    if (size > limits.maxFileBytes) {
      skipped.push(path);
      continue;
    }
    if (files.length >= limits.maxEntries) throw new AppError('TOO_LARGE', 'The archive has too many files.');
    const key = path.toLowerCase();
    if (seen.has(key)) throw new AppError('VALIDATION', `The archive has two files that collide on Windows (${path}).`);
    seen.add(key);
    if (path === '.gitmodules') hasSubmodules = true;
    files.push({ path, data: Buffer.from(data) });
  }
  return { files, commit, hasSubmodules, skipped };
}
