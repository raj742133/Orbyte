// Workspace file operations. All paths go through fs-policy; writes are atomic with a hash check (R1, R2, R13, R17).
import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, open, readdir, readFile, rename, stat, unlink } from 'node:fs/promises';
import { basename, dirname, join, sep } from 'node:path';
import type { DirEntry, Encoding, Eol, FileContent, ListResult, SearchResult, WriteResult } from '../shared/schemas/workspace';
import { AppError } from './errors';
import type { WorkspacePolicy } from './fs-policy';
import { withLockRetry, type RetryLog } from './fs-retry';
import { POWERSHELL, run, TASKKILL } from './process';

const ICACLS = join(dirname(TASKKILL), 'icacls.exe');
const PS_COPY_DACL =
  "$s=(Get-Acl -LiteralPath $env:ORB_FROM).GetSecurityDescriptorSddlForm('Access');" +
  '$b=Get-Acl -LiteralPath $env:ORB_TO;$b.SetSecurityDescriptorSddlForm($s,"Access");Set-Acl -LiteralPath $env:ORB_TO -AclObject $b';

/** True when a Windows file has any explicit (non-inherited) ACE, i.e. a rename would silently reset its permissions. */
export async function hasCustomAcl(file: string): Promise<boolean> {
  const r = await run(ICACLS, [file], { timeoutMs: 10_000 });
  if (r.code !== 0) throw new Error(`icacls failed (${r.code})`);
  const aces = r.stdout.match(/[^\s:]+:(\([^)]*\))+/g) ?? [];
  return aces.some((a) => !a.includes('(I)'));
}

/**
 * Windows: a rename gives the new file the folder's inherited ACL, dropping explicit grants/denies on the old file.
 * If the target has any explicit ACE, copy its DACL onto the temp file first. Fails closed: a save that cannot
 * preserve permissions is refused rather than silently widening or narrowing access. Plain files cost one icacls call.
 */
async function preserveAcl(from: string, to: string): Promise<void> {
  if (process.platform !== 'win32') return;
  try {
    if (!(await hasCustomAcl(from))) return;
    const enc = Buffer.from(PS_COPY_DACL, 'utf16le').toString('base64');
    const r = await run(POWERSHELL, ['-NoProfile', '-NonInteractive', '-EncodedCommand', enc], {
      timeoutMs: 20_000,
      env: { ...process.env, ORB_FROM: from, ORB_TO: to },
    });
    if (r.code !== 0) throw new Error(`Set-Acl failed (${r.code})`);
  } catch {
    throw new AppError('INTERNAL', 'Could not preserve the file permissions, so the save was refused');
  }
}

export const MAX_READ_BYTES = 5 * 1024 * 1024;
export const MAX_BINARY_BYTES = 25 * 1024 * 1024;
export const MAX_LIST_ENTRIES = 5000;
export const MAX_WALK_FILES = 20_000;
export const MAX_SEARCH_MATCHES = 500;
const MAX_SEARCH_FILE_BYTES = 1024 * 1024;
const SKIP_DIRS = new Set(['.git', 'node_modules', '.hg', '.svn']);

export const sha256 = (buf: Uint8Array): string => createHash('sha256').update(buf).digest('hex');

const UTF8_BOM = [0xef, 0xbb, 0xbf];
const UTF16LE_BOM = [0xff, 0xfe];
const startsWith = (b: Uint8Array, sig: number[]) => sig.every((v, i) => b[i] === v);

/** Decode text or throw BINARY. Only BOM-marked UTF-16LE is accepted; other UTF-16 looks binary (NUL bytes). */
export function decodeText(buf: Uint8Array): { content: string; encoding: Encoding; eol: Eol } {
  let content: string;
  let encoding: Encoding;
  if (startsWith(buf, UTF16LE_BOM)) {
    if ((buf.length - 2) % 2 !== 0) throw new AppError('BINARY', 'File is not valid UTF-16 text');
    content = new TextDecoder('utf-16le', { fatal: true }).decode(buf.subarray(2));
    encoding = 'utf16le';
  } else {
    const hasBom = startsWith(buf, UTF8_BOM);
    const body = hasBom ? buf.subarray(3) : buf;
    if (body.subarray(0, 8192).includes(0)) throw new AppError('BINARY', 'Binary files cannot be opened in the editor');
    try {
      content = new TextDecoder('utf-8', { fatal: true }).decode(body);
    } catch {
      throw new AppError('BINARY', 'File is not valid UTF-8 text');
    }
    encoding = hasBom ? 'utf8bom' : 'utf8';
  }
  const crlf = content.match(/\r\n/g)?.length ?? 0;
  const lf = (content.match(/\n/g)?.length ?? 0) - crlf;
  return { content, encoding, eol: crlf > lf ? 'crlf' : 'lf' };
}

/** Encode with the file's original encoding, normalising every line ending to its original EOL. */
export function encodeText(content: string, encoding: Encoding, eol: Eol): Buffer {
  const lf = content.replace(/\r\n/g, '\n');
  const text = eol === 'crlf' ? lf.replace(/\n/g, '\r\n') : lf;
  if (encoding === 'utf16le') return Buffer.concat([Buffer.from(UTF16LE_BOM), Buffer.from(text, 'utf16le')]);
  const body = Buffer.from(text, 'utf8');
  return encoding === 'utf8bom' ? Buffer.concat([Buffer.from(UTF8_BOM), body]) : body;
}

async function readBounded(abs: string): Promise<Buffer> {
  const st = await stat(abs);
  if (st.isDirectory()) throw new AppError('PATH_REJECTED', 'Path is a folder');
  if (!st.isFile()) throw new AppError('PATH_REJECTED', 'Not a regular file');
  if (st.size > MAX_READ_BYTES) throw new AppError('TOO_LARGE', `File is larger than ${MAX_READ_BYTES / 1024 / 1024} MB`);
  return readFile(abs);
}

const joinRel = (parent: string, name: string) => (parent ? `${parent}/${name}` : name);

export interface Workspace {
  readonly root: string;
  list(rel: string): Promise<ListResult>;
  read(rel: string): Promise<FileContent>;
  /** Raw bytes of a file for the viewers (images, Office files, notebooks), same path policy, up to MAX_BINARY_BYTES. */
  readBinary(rel: string): Promise<{ path: string; base64: string; size: number }>;
  /** Every regular file path (bounded), skipping .git and node_modules; links are not followed. */
  files(): Promise<{ files: string[]; truncated: boolean }>;
  /** Literal text search over text files (bounded). */
  search(query: string, caseSensitive: boolean): Promise<SearchResult>;
  write(rel: string, content: string, expectedHash: string | null): Promise<WriteResult>;
  /** Creates one folder; its parent must exist and the name must be free. */
  mkdir(rel: string): Promise<void>;
  /** Renames or moves inside the workspace. Never overwrites. */
  rename(from: string, to: string): Promise<void>;
  /** Moves to the OS trash (recoverable). Needs the trash hook. */
  remove(rel: string): Promise<void>;
  /** Shows an existing item in the OS file manager (Electron's shell.showItemInFolder). Never opens or runs it. */
  reveal(rel: string): Promise<void>;
}

export interface WorkspaceHooks {
  log?: RetryLog;
  /** Test seam: runs after the temp file is written, before the pre-rename re-checks. */
  beforeCommit?: () => Promise<void>;
  /** Moves an absolute path to the OS trash (Electron's shell.trashItem). Absent = delete is unavailable. */
  trash?: (abs: string) => Promise<void>;
  /** Shows an absolute path in the OS file manager. Absent = reveal is unavailable. */
  reveal?: (abs: string) => void;
}

export function createWorkspace(policy: WorkspacePolicy, hooks: WorkspaceHooks = {}): Workspace {
  async function list(rel: string): Promise<ListResult> {
    const { abs, exists } = await policy.resolveForRead(rel);
    if (!exists) throw new AppError('NOT_FOUND', 'Folder not found');
    const dirents = await readdir(abs, { withFileTypes: true });
    const entries: DirEntry[] = dirents.slice(0, MAX_LIST_ENTRIES).map((d) => ({
      name: d.name,
      path: joinRel(rel, d.name),
      kind: d.isSymbolicLink() ? 'link' : d.isDirectory() ? 'dir' : d.isFile() ? 'file' : 'other',
    }));
    entries.sort((a, b) => Number(b.kind === 'dir') - Number(a.kind === 'dir') || a.name.localeCompare(b.name));
    return { entries, truncated: dirents.length > MAX_LIST_ENTRIES };
  }

  async function files(): Promise<{ files: string[]; truncated: boolean }> {
    const out: string[] = [];
    const queue = [''];
    let truncated = false;
    while (queue.length && !truncated) {
      const dir = queue.shift() as string;
      let dirents;
      try {
        const { abs, exists } = await policy.resolveForRead(dir);
        if (!exists) continue;
        dirents = await readdir(abs, { withFileTypes: true });
      } catch {
        continue; // an unreadable or rejected folder is skipped, not fatal
      }
      dirents.sort((a, b) => a.name.localeCompare(b.name));
      for (const d of dirents) {
        const rel = joinRel(dir, d.name);
        if (d.isDirectory()) {
          if (!SKIP_DIRS.has(d.name)) queue.push(rel);
        } else if (d.isFile()) {
          if (out.length >= MAX_WALK_FILES) {
            truncated = true;
            break;
          }
          out.push(rel);
        }
      }
    }
    return { files: out, truncated };
  }

  async function search(query: string, caseSensitive: boolean): Promise<SearchResult> {
    const needle = caseSensitive ? query : query.toLowerCase();
    const matches: SearchResult['matches'] = [];
    const all = await files();
    let truncated = all.truncated;
    for (const rel of all.files) {
      if (matches.length >= MAX_SEARCH_MATCHES) {
        truncated = true;
        break;
      }
      let content: string;
      try {
        const { abs, exists } = await policy.resolveForRead(rel);
        if (!exists || (await stat(abs)).size > MAX_SEARCH_FILE_BYTES) continue;
        content = decodeText(await readFile(abs)).content;
      } catch {
        continue; // binary, unreadable or rejected: not searchable
      }
      const lines = content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const hay = caseSensitive ? lines[i] as string : (lines[i] as string).toLowerCase();
        if (!hay.includes(needle)) continue;
        matches.push({ path: rel, line: i + 1, text: (lines[i] as string).trim().slice(0, 300) });
        if (matches.length >= MAX_SEARCH_MATCHES) break;
      }
    }
    return { matches, truncated };
  }

  async function read(rel: string): Promise<FileContent> {
    const { abs, exists } = await policy.resolveForRead(rel);
    if (!exists) throw new AppError('NOT_FOUND', 'File not found');
    const buf = await readBounded(abs);
    return { path: rel, ...decodeText(buf), hash: sha256(buf), size: buf.length };
  }

  async function readBinary(rel: string): Promise<{ path: string; base64: string; size: number }> {
    const { abs, exists } = await policy.resolveForRead(rel);
    if (!exists) throw new AppError('NOT_FOUND', 'File not found');
    const st = await stat(abs);
    if (!st.isFile()) throw new AppError('PATH_REJECTED', 'Not a regular file');
    if (st.size > MAX_BINARY_BYTES) throw new AppError('TOO_LARGE', `File is larger than ${MAX_BINARY_BYTES / 1024 / 1024} MB`);
    const buf = await readFile(abs);
    return { path: rel, base64: buf.toString('base64'), size: buf.length };
  }

  async function currentHash(abs: string): Promise<string | null> {
    try {
      return sha256(await readBounded(abs));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  async function write(rel: string, content: string, expectedHash: string | null): Promise<WriteResult> {
    if (rel === '') throw new AppError('PATH_REJECTED', 'Path rejected: empty');
    const target = await policy.resolveForWrite(rel);
    const parent = dirname(target.abs);
    const parentSt = await lstat(parent).catch(() => null);
    if (!parentSt?.isDirectory()) throw new AppError('NOT_FOUND', 'Parent folder does not exist');

    let encoding: Encoding = 'utf8';
    let eol: Eol = /\r\n/.test(content) ? 'crlf' : 'lf';
    let actual: string | null = null;
    if (target.exists) {
      const buf = await readBounded(target.abs);
      actual = sha256(buf);
      ({ encoding, eol } = decodeText(buf));
    }
    if (actual !== expectedHash) {
      throw new AppError('CONFLICT', 'The file changed on disk since it was opened. Reload it before saving.');
    }

    const bytes = encodeText(content, encoding, eol);
    const tmp = join(parent, `.${basename(target.abs)}.orbyte-${randomBytes(6).toString('hex')}.tmp`);
    const fh = await open(tmp, 'wx');
    let committed = false;
    try {
      await fh.writeFile(bytes);
      await fh.sync();
      await fh.close();
      if (target.exists) await preserveAcl(target.abs, tmp);
      await hooks.beforeCommit?.();
      // P2-3: the path must still resolve to the same place with no link on it, and the file must be unchanged.
      const again = await policy.resolveForWrite(rel);
      if (again.abs.toLowerCase() !== target.abs.toLowerCase()) throw new AppError('PATH_REJECTED', 'Path changed during save');
      if ((await currentHash(target.abs)) !== expectedHash) {
        throw new AppError('CONFLICT', 'The file changed on disk while saving. Reload it before saving.');
      }
      await withLockRetry(`rename ${rel}`, () => rename(tmp, target.abs), hooks.log);
      committed = true;
    } finally {
      if (!committed) {
        await fh.close().catch(() => undefined);
        await unlink(tmp).catch(() => undefined);
      }
    }
    return { hash: sha256(bytes), size: bytes.length };
  }

  async function makeDir(rel: string): Promise<void> {
    if (rel === '') throw new AppError('PATH_REJECTED', 'Path rejected: empty');
    const target = await policy.resolveForWrite(rel);
    if (target.exists) throw new AppError('CONFLICT', 'A file or folder with that name already exists.');
    const parentSt = await lstat(dirname(target.abs)).catch(() => null);
    if (!parentSt?.isDirectory()) throw new AppError('NOT_FOUND', 'Parent folder does not exist');
    await mkdir(target.abs);
  }

  async function renamePath(from: string, to: string): Promise<void> {
    if (from === '' || to === '') throw new AppError('PATH_REJECTED', 'Path rejected: empty');
    const src = await policy.resolveForWrite(from);
    const dst = await policy.resolveForWrite(to);
    if (!src.exists) throw new AppError('NOT_FOUND', 'The item no longer exists.');
    const caseOnly = src.abs !== dst.abs && src.abs.toLowerCase() === dst.abs.toLowerCase();
    if (dst.exists && !caseOnly) throw new AppError('CONFLICT', 'A file or folder with that name already exists.');
    if (dst.abs.toLowerCase().startsWith(src.abs.toLowerCase() + sep)) throw new AppError('PATH_REJECTED', 'A folder cannot be moved into itself.');
    const parentSt = await lstat(dirname(dst.abs)).catch(() => null);
    if (!parentSt?.isDirectory()) throw new AppError('NOT_FOUND', 'Destination folder does not exist');
    await withLockRetry(`rename ${from}`, () => rename(src.abs, dst.abs), hooks.log);
  }

  async function removePath(rel: string): Promise<void> {
    if (rel === '') throw new AppError('PATH_REJECTED', 'Path rejected: empty');
    if (!hooks.trash) throw new AppError('PROVIDER_FAILED', 'Deleting is not available here.');
    const target = await policy.resolveForWrite(rel);
    if (!target.exists) throw new AppError('NOT_FOUND', 'The item no longer exists.');
    await hooks.trash(target.abs);
  }

  async function revealPath(rel: string): Promise<void> {
    if (!hooks.reveal) throw new AppError('PROVIDER_FAILED', 'Revealing is not available here.');
    const target = await policy.resolveForWrite(rel);
    if (!target.exists) throw new AppError('NOT_FOUND', 'The item no longer exists.');
    hooks.reveal(target.abs);
  }

  return { root: policy.root, list, read, readBinary, files, search, write, mkdir: makeDir, rename: renamePath, remove: removePath, reveal: revealPath };
}
