// Workspace read/list/write: encodings, EOL, stale-hash conflicts (R13), atomic rename, lock retry (R17), TOCTOU (R2).
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkspacePolicy } from '../../src/main/fs-policy';
import { RETRY_DELAYS_MS, withLockRetry } from '../../src/main/fs-retry';
import { createWorkspace, decodeText, encodeText, MAX_READ_BYTES, sha256 } from '../../src/main/workspace';
import { makeTempDir } from '../fixtures/temp-dirs';

let base: string;
let root: string;
beforeEach(() => {
  base = realpathSync.native(makeTempDir(join(tmpdir(), 'orbyte-ws-')));
  root = join(base, 'ws');
  mkdirSync(join(root, 'src'), { recursive: true });
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const ws = (hooks = {}) => createWorkspace(createWorkspacePolicy(root), hooks);
const put = (rel: string, data: string | Buffer) => writeFileSync(join(root, rel), data);
const tmpLeft = () => readdirSync(join(root, 'src')).filter((f) => f.endsWith('.tmp'));

describe('decodeText / encodeText', () => {
  it('round-trips utf8, utf8 BOM and utf16le BOM, keeping CRLF', () => {
    for (const enc of ['utf8', 'utf8bom', 'utf16le'] as const) {
      const bytes = encodeText('a\nb\r\nc', enc, 'crlf');
      const d = decodeText(bytes);
      expect(d).toEqual({ content: 'a\r\nb\r\nc', encoding: enc, eol: 'crlf' });
    }
  });
  it('rejects binary and invalid UTF-8', () => {
    expect(() => decodeText(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]))).toThrow(expect.objectContaining({ code: 'BINARY' }));
    expect(() => decodeText(Buffer.from([0xc3, 0x28]))).toThrow(expect.objectContaining({ code: 'BINARY' }));
  });
});

describe('list and read', () => {
  it('lists folders first, sorted', async () => {
    put('src/b.ts', '');
    put('a.md', '');
    mkdirSync(join(root, 'zdir'));
    const res = await ws().list('');
    expect(res.entries.map((e) => [e.name, e.kind])).toEqual([['src', 'dir'], ['zdir', 'dir'], ['a.md', 'file']]);
    expect((await ws().list('src')).entries[0]).toEqual({ name: 'b.ts', path: 'src/b.ts', kind: 'file' });
  });
  it('reads text with hash, refuses large and missing files', async () => {
    put('src/a.ts', 'x\r\ny\r\n');
    const f = await ws().read('src/a.ts');
    expect(f).toMatchObject({ content: 'x\r\ny\r\n', encoding: 'utf8', eol: 'crlf', size: 6 });
    expect(f.hash).toBe(sha256(Buffer.from('x\r\ny\r\n')));
    put('big.txt', Buffer.alloc(MAX_READ_BYTES + 1, 0x61));
    await expect(ws().read('big.txt')).rejects.toMatchObject({ code: 'TOO_LARGE' });
    await expect(ws().read('nope.txt')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(ws().read('src')).rejects.toMatchObject({ code: 'PATH_REJECTED' });
  });
});

describe('write', () => {
  it('saves an edit atomically, keeping BOM and CRLF, and leaves no temp file', async () => {
    put('src/a.ts', encodeText('one\r\ntwo\r\n', 'utf8bom', 'crlf'));
    const w = ws();
    const f = await w.read('src/a.ts');
    const res = await w.write('src/a.ts', 'one\ntwo\nthree\n', f.hash);
    const disk = readFileSync(join(root, 'src/a.ts'));
    expect(disk).toEqual(encodeText('one\r\ntwo\r\nthree\r\n', 'utf8bom', 'crlf'));
    expect(res.hash).toBe(sha256(disk));
    expect(tmpLeft()).toEqual([]);
  });

  it('creates a new file only with a null hash; refuses null hash over an existing file', async () => {
    const w = ws();
    await w.write('src/new.ts', 'hi', null);
    expect(readFileSync(join(root, 'src/new.ts'), 'utf8')).toBe('hi');
    await expect(w.write('src/new.ts', 'again', null)).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(w.write('src/missing/x.ts', 'x', null)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('refuses a stale hash and never overwrites the concurrent edit (R13)', async () => {
    put('src/a.ts', 'v1');
    const w = ws();
    const f = await w.read('src/a.ts');
    put('src/a.ts', 'edited elsewhere');
    await expect(w.write('src/a.ts', 'mine', f.hash)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(readFileSync(join(root, 'src/a.ts'), 'utf8')).toBe('edited elsewhere');
  });

  it('aborts when the file changes between the temp write and the rename', async () => {
    put('src/a.ts', 'v1');
    const w = ws({ beforeCommit: async () => put('src/a.ts', 'raced') });
    const f = await w.read('src/a.ts');
    await expect(w.write('src/a.ts', 'mine', f.hash)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(readFileSync(join(root, 'src/a.ts'), 'utf8')).toBe('raced');
    expect(tmpLeft()).toEqual([]);
  });

  it('aborts when the parent folder is swapped for a junction mid-save (R2 race)', async () => {
    const outside = join(base, 'outside');
    mkdirSync(outside);
    put('src/a.ts', 'v1');
    const w = ws({
      beforeCommit: async () => {
        renameSync(join(root, 'src'), join(root, 'src-moved'));
        symlinkSync(outside, join(root, 'src'), 'junction');
      },
    });
    const f = await w.read('src/a.ts');
    await expect(w.write('src/a.ts', 'evil', f.hash)).rejects.toMatchObject({ code: 'PATH_REJECTED' });
    expect(readdirSync(outside)).toEqual([]);
  });

  it('refuses ".." and absolute paths before touching disk', async () => {
    await expect(ws().write('../escape.txt', 'x', null)).rejects.toMatchObject({ code: 'PATH_REJECTED' });
    await expect(ws().write(join(base, 'abs.txt'), 'x', null)).rejects.toMatchObject({ code: 'PATH_REJECTED' });
    expect(existsSync(join(base, 'escape.txt'))).toBe(false);
  });
});

describe('withLockRetry (R17)', () => {
  const busy = () => Object.assign(new Error('busy'), { code: 'EBUSY' });

  it('retries EBUSY with logged backoff and then succeeds', async () => {
    const log = vi.fn();
    const sleep = vi.fn(async (_ms: number) => undefined);
    let n = 0;
    const op = async () => {
      if (n++ < 3) throw busy();
      return 'ok';
    };
    expect(await withLockRetry('t', op, log, sleep)).toBe('ok');
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([20, 40, 80]);
    expect(log).toHaveBeenCalledTimes(3);
  });

  it('gives up after 5 retries and rethrows; does not retry other errors', async () => {
    const sleep = vi.fn(async () => undefined);
    const op = vi.fn(async () => {
      throw busy();
    });
    await expect(withLockRetry('t', op, () => undefined, sleep)).rejects.toMatchObject({ code: 'EBUSY' });
    expect(op).toHaveBeenCalledTimes(RETRY_DELAYS_MS.length + 1);
    const enoent = vi.fn(async () => {
      throw Object.assign(new Error('x'), { code: 'ENOENT' });
    });
    await expect(withLockRetry('t', enoent, () => undefined, sleep)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(enoent).toHaveBeenCalledTimes(1);
  });

  it.runIf(process.platform === 'win32')('a real locked target is retried and the save fails cleanly', async () => {
    // A handle opened without FILE_SHARE_DELETE blocks rename-over on Windows. Node opens files that way.
    put('src/a.ts', 'v1');
    const { open } = await import('node:fs/promises');
    const w = ws({ log: vi.fn() });
    const f = await w.read('src/a.ts');
    const fh = await open(join(root, 'src/a.ts'), 'r');
    try {
      const res = await w.write('src/a.ts', 'v2', f.hash).then(
        () => 'saved',
        (e: { code?: string }) => e.code,
      );
      // Either Windows let the rename through (POSIX semantics on newer NTFS) or it failed after retries.
      expect(['saved', 'EPERM', 'EACCES', 'EBUSY']).toContain(res);
      expect(tmpLeft()).toEqual([]);
    } finally {
      await fh.close();
    }
  });
});

// Windows: a rename resets a file to the folder's inherited ACL; an explicit grant must survive a save.
describe.runIf(process.platform === 'win32')('write preserves a custom ACL', () => {
  const icacls = join(process.env['SystemRoot'] ?? 'C:\Windows', 'System32', 'icacls.exe');
  const acl = (f: string) => execFileSync(icacls, [f], { encoding: 'utf8' });
  const GUESTS = 'S-1-5-32-546'; // BUILTIN\Guests, a SID that is not in a temp dir's inherited ACL
  it('keeps an explicit ACE across a save', async () => {
    put('src/acl.txt', 'one');
    execFileSync(icacls, [join(root, 'src/acl.txt'), '/grant', `*${GUESTS}:(R)`]);
    expect(acl(join(root, 'src/acl.txt'))).toMatch(/Guests:\(R\)/i);
    const w = ws();
    const r = await w.read('src/acl.txt');
    await w.write('src/acl.txt', 'two', r.hash);
    expect(readFileSync(join(root, 'src/acl.txt'), 'utf8')).toBe('two');
    expect(acl(join(root, 'src/acl.txt'))).toMatch(/Guests:\(R\)/i);
    expect(tmpLeft()).toEqual([]);
  }, 30_000);
  it('leaves the effective permissions of an ordinary file unchanged', async () => {
    put('src/plain.txt', 'one');
    const before = acl(join(root, 'src/plain.txt')).replace(/^.*?\s{2,}/, '').replace(/\(I\)/g, '');
    const w = ws();
    const r = await w.read('src/plain.txt');
    await w.write('src/plain.txt', 'two', r.hash);
    expect(acl(join(root, 'src/plain.txt')).replace(/^.*?\s{2,}/, '').replace(/\(I\)/g, '')).toBe(before);
  }, 30_000);
});
