// SECURITY R1, R2, P2-1, P2-2: path traversal, device names, ADS, UNC, links/junctions.
import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWorkspacePolicy, isInside, openWorkspaceRoot, splitRelative } from '../../src/main/fs-policy';
import { POWERSHELL } from '../../src/main/process';
import { makeTempDir } from '../fixtures/temp-dirs';

const BAD = [
  '..',
  '../x',
  'a/../../x',
  'a/./b',
  './a',
  'a//b',
  'a/',
  '/etc/passwd',
  '\\Windows',
  '\\\\server\\share\\x',
  '\\\\?\\C:\\x',
  '\\\\.\\PhysicalDrive0',
  '//server/share',
  'C:\\Windows\\win.ini',
  'c:x',
  'file.txt:stream',
  'file.txt::$DATA',
  'CON',
  'con.txt',
  'a/NUL',
  'nul.tar.gz',
  'COM1',
  'lpt9.log',
  'CONIN$',
  'trailing.',
  'trailing ',
  'a\0b',
  'a\nb',
  'a<b',
  'a|b',
  'what?',
  'star*',
  'x'.repeat(1025),
  Array(65).fill('a').join('/'),
];
const GOOD = ['', 'a', 'src/main.ts', 'a\\b', '.gitignore', 'con-fig.ts', 'console.log', 'COM10', 'a b/c d.txt', 'ünïcödé/文件.md'];

describe('splitRelative', () => {
  it.each(BAD)('rejects %j', (p) => {
    expect(() => splitRelative(p)).toThrow(expect.objectContaining({ code: 'PATH_REJECTED' }));
  });
  it.each(GOOD)('accepts %j', (p) => {
    expect(() => splitRelative(p)).not.toThrow();
  });
});

describe('isInside', () => {
  it('is separator-aware and case-insensitive on Windows', () => {
    expect(isInside('C:\\ws', 'C:\\ws\\a')).toBe(true);
    expect(isInside('C:\\ws', 'C:\\ws')).toBe(true);
    expect(isInside('C:\\ws', 'C:\\ws2\\a')).toBe(false);
    expect(isInside('C:\\ws', 'C:\\')).toBe(false);
    if (process.platform === 'win32') expect(isInside('C:\\WS', 'c:\\ws\\A')).toBe(true);
  });
});

let base: string;
let root: string;
let outside: string;

beforeAll(() => {
  base = realpathSync.native(makeTempDir(join(tmpdir(), 'orbyte-path-')));
  root = join(base, 'ws');
  outside = join(base, 'ws2');
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(root, 'src', 'a.txt'), 'inside');
  writeFileSync(join(outside, 'secret.txt'), 'outside');
  mkdirSync(join(root, 'real'));
  writeFileSync(join(root, 'real', 'f.txt'), 'x');
  mkdirSync(join(root, 'longfoldername'));
  writeFileSync(join(root, 'longfoldername', 'f.txt'), 'x');
  mkdirSync(join(root, '.git'));
  writeFileSync(join(root, '.git', 'config'), '[core]\n');
  symlinkSync(outside, join(root, 'escape'), 'junction');
  symlinkSync(join(root, 'real'), join(root, 'innerlink'), 'junction');
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe('createWorkspacePolicy', () => {
  it('resolves existing and new paths inside the root (P2-1)', async () => {
    const p = createWorkspacePolicy(root);
    expect(await p.resolveForRead('src/a.txt')).toEqual({ abs: join(root, 'src', 'a.txt'), exists: true });
    expect(await p.resolveForWrite('src/new/deep.txt')).toEqual({ abs: join(root, 'src', 'new', 'deep.txt'), exists: false });
    expect(await p.resolveForRead('')).toEqual({ abs: root, exists: true });
  });

  it('rejects a junction that escapes the workspace, for reads and writes (R2)', async () => {
    const p = createWorkspacePolicy(root);
    await expect(p.resolveForRead('escape/secret.txt')).rejects.toMatchObject({ code: 'PATH_REJECTED' });
    await expect(p.resolveForWrite('escape/new.txt')).rejects.toMatchObject({ code: 'PATH_REJECTED' });
  });

  it('allows reads through an inside junction but refuses writes through it (v1 rule)', async () => {
    const p = createWorkspacePolicy(root);
    expect((await p.resolveForRead('innerlink/f.txt')).abs).toBe(join(root, 'real', 'f.txt'));
    await expect(p.resolveForWrite('innerlink/f.txt')).rejects.toMatchObject({ code: 'PATH_REJECTED' });
  });

  it('a sibling folder sharing the prefix is outside (C:\\ws vs C:\\ws2)', async () => {
    const p = createWorkspacePolicy(root);
    expect(isInside(root, join(outside, 'secret.txt'))).toBe(false);
    await expect(p.resolveForRead('../ws2/secret.txt')).rejects.toMatchObject({ code: 'PATH_REJECTED' });
  });

  it('refuses writes under .git (any case, any depth) but still allows reads', async () => {
    const p = createWorkspacePolicy(root);
    for (const rel of ['.git', '.git/config', '.GIT/hooks/pre-commit', 'src/.git/x', '.Git/new/deep.txt']) {
      await expect(p.resolveForWrite(rel)).rejects.toMatchObject({ code: 'PATH_REJECTED' });
    }
    expect((await p.resolveForRead('.git/config')).exists).toBe(true);
    expect((await p.resolveForWrite('.gitignore')).abs).toBe(join(root, '.gitignore'));
  });

  // P2-2: an 8.3 short name must not slip past the realpath check. Skipped where 8.3 generation is off.
  it.runIf(process.platform === 'win32')('canonicalizes 8.3 short names; reads land on the long path, writes are refused', async (ctx) => {
    const p = createWorkspacePolicy(root);
    const short = (rel: string) => {
      const out = execFileSync(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', '(New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:ORBYTE_P).ShortPath'], {
        env: { ...process.env, ORBYTE_P: join(root, rel) },
        encoding: 'utf8',
      }).trim();
      return out.split('\\').pop()!;
    };
    const longShort = short('longfoldername');
    const gitShort = short('.git');
    if (longShort.toLowerCase() === 'longfoldername') return ctx.skip(); // 8.3 names disabled on this volume
    expect(longShort).toMatch(/~\d/);
    expect((await p.resolveForRead(`${longShort}/f.txt`)).abs).toBe(join(root, 'longfoldername', 'f.txt'));
    await expect(p.resolveForWrite(`${longShort}/f.txt`)).rejects.toMatchObject({ code: 'PATH_REJECTED' });
    await expect(p.resolveForWrite(`${longShort}/new.txt`)).rejects.toMatchObject({ code: 'PATH_REJECTED' });
    expect(gitShort.toLowerCase()).not.toBe('.git');
    await expect(p.resolveForWrite(`${gitShort}/config`)).rejects.toMatchObject({ code: 'PATH_REJECTED' });
  });

  it.runIf(process.platform === 'win32')('case variants resolve to the same canonical path', async () => {
    const p = createWorkspacePolicy(root);
    expect((await p.resolveForRead('SRC/A.TXT')).abs.toLowerCase()).toBe(join(root, 'src', 'a.txt').toLowerCase());
  });
});

describe('openWorkspaceRoot', () => {
  it('canonicalizes a folder and rejects UNC, files and missing paths', async () => {
    expect(await openWorkspaceRoot(root)).toBe(root);
    await expect(openWorkspaceRoot('\\\\server\\share')).rejects.toMatchObject({ code: 'PATH_REJECTED' });
    await expect(openWorkspaceRoot(join(root, 'src', 'a.txt'))).rejects.toMatchObject({ code: 'PATH_REJECTED' });
    await expect(openWorkspaceRoot(join(root, 'missing'))).rejects.toMatchObject({ code: 'PATH_REJECTED' });
  });
});
