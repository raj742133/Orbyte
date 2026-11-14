// Phase 8: the archive reader must refuse every hostile archive before anything reaches disk (SECURITY R12).
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { DEFAULT_LIMITS, readTarGz, safeRelPath } from '../../src/main/skills/archive';
import { frontmatter, inspectArchive, slug } from '../../src/main/skills/inspect';
import { pax, tarGz, type Entry } from '../fixtures/tar';

const read = (entries: Entry[], limits = DEFAULT_LIMITS) => readTarGz(tarGz(entries), limits);
const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return 'NO_ERROR';
};

describe('safeRelPath', () => {
  it('accepts ordinary relative paths', () => {
    expect(safeRelPath('a/b/SKILL.md')).toBe('a/b/SKILL.md');
    expect(safeRelPath('dir/')).toBe('dir');
  });
  it.each([
    '', '/etc/passwd', '../x', 'a/../b', 'a/./b', 'a//b', 'C:/x', 'a:stream', 'a\\b', 'a\u0000b', 'a\nb',
    'nul', 'a/CON.txt', 'a/lpt1', 'a/b.', 'a/b ', 'a/x?y', 'a/x*', 'a/<b>', '.git/config', 'a/.GIT/hooks/x', 'x'.repeat(241),
  ])('rejects %j', (p) => {
    expect(code(() => safeRelPath(p))).toBe('PATH_REJECTED');
  });
});

describe('readTarGz', () => {
  it('reads a normal archive, strips the top folder and reports the pinned commit', () => {
    const sha = 'a'.repeat(40);
    const a = read([pax('g', { comment: sha }), { name: 'repo-abc/', type: '5' }, { name: 'repo-abc/SKILL.md', data: 'hi' }, { name: 'repo-abc/sub/x.txt', data: 'x' }]);
    expect(a.commit).toBe(sha);
    expect(a.files.map((f) => f.path)).toEqual(['SKILL.md', 'sub/x.txt']);
    expect(a.files[0]!.data.toString()).toBe('hi');
    expect(a.hasSubmodules).toBe(false);
  });

  it('honours pax and GNU long names, and still validates them', () => {
    const long = `repo/${'d'.repeat(60)}/${'e'.repeat(60)}/f.txt`;
    expect(read([pax('x', { path: long }), { name: 'short', data: '1' }]).files[0]!.path).toBe(long.slice(5));
    expect(read([{ name: '././@LongLink', type: 'L', data: `${long}\0` }, { name: 'short', data: '1' }]).files[0]!.path).toBe(long.slice(5));
    expect(code(() => read([pax('x', { path: 'repo/../../evil' }), { name: 'repo/ok', data: '1' }]))).toBe('PATH_REJECTED');
    expect(code(() => read([{ name: '././@LongLink', type: 'L', data: 'repo/../../evil\0' }, { name: 'repo/ok', data: '1' }]))).toBe('PATH_REJECTED');
  });

  it.each([
    ['traversal', 'repo/../../outside.txt'],
    ['traversal in the top folder', '../outside.txt'],
    ['absolute path', '/etc/cron.d/x'],
    ['drive letter', 'repo/C:/Windows/x'],
    ['backslash traversal', 'repo/..\\..\\x'],
    ['reserved device name', 'repo/aux.txt'],
    ['git metadata', 'repo/.git/hooks/pre-commit'],
    ['alternate data stream', 'repo/SKILL.md:hidden'],
  ])('rejects %s', (_what, name) => {
    expect(code(() => read([{ name, data: 'x' }]))).toBe('PATH_REJECTED');
  });

  it('rejects symlinks, hard links, pax link records and device entries', () => {
    expect(code(() => read([{ name: 'repo/link', type: '2', linkname: '/etc/passwd' }]))).toBe('VALIDATION');
    expect(code(() => read([{ name: 'repo/link', type: '1', linkname: 'repo/SKILL.md' }]))).toBe('VALIDATION');
    expect(code(() => read([pax('x', { linkpath: '../../x' }), { name: 'repo/a', data: 'x' }]))).toBe('VALIDATION');
    for (const type of ['3', '4', '6', '7', 'S']) expect(code(() => read([{ name: 'repo/dev', type }]))).toBe('VALIDATION');
  });

  it('rejects a file outside the single top-level folder', () => {
    expect(code(() => read([{ name: 'loose.txt', data: 'x' }]))).toBe('VALIDATION');
  });

  it('rejects names that collide on a case-insensitive disk', () => {
    expect(code(() => read([{ name: 'repo/Skill.md', data: 'a' }, { name: 'repo/SKILL.md', data: 'b' }]))).toBe('VALIDATION');
  });

  it('refuses a decompression bomb without unpacking it', () => {
    const bomb = gzipSync(Buffer.alloc(8 * 1024 * 1024));
    expect(bomb.length).toBeLessThan(20_000);
    expect(code(() => readTarGz(bomb, { ...DEFAULT_LIMITS, maxUnpackedBytes: 1024 * 1024 }))).toBe('TOO_LARGE');
  });

  it('enforces per-file size and file count caps', () => {
    const big = read([{ name: 'repo/big', data: Buffer.alloc(2000) }, { name: 'repo/SKILL.md', data: 'x' }], { ...DEFAULT_LIMITS, maxFileBytes: 1000 });
    expect(big.skipped).toEqual(['big']);
    expect(big.files.map((f) => f.path)).toEqual(['SKILL.md']);
    const many = Array.from({ length: 6 }, (_, i) => ({ name: `repo/f${i}`, data: 'x' }));
    expect(code(() => read(many, { ...DEFAULT_LIMITS, maxEntries: 5 }))).toBe('TOO_LARGE');
  });

  it('rejects garbage, truncated archives and corrupt or base-256 size fields', () => {
    expect(code(() => readTarGz(Buffer.from('not gzip')))).toBe('VALIDATION');
    const good = tarGz([{ name: 'repo/a', data: Buffer.alloc(2000, 1) }], { raw: true });
    expect(code(() => readTarGz(gzipSync(good.subarray(0, 1024))))).toBe('VALIDATION');
    const corrupt = Buffer.from(good);
    corrupt.write('zzzzzzzzzzz', 124, 'latin1');
    expect(code(() => readTarGz(gzipSync(corrupt)))).toBe('VALIDATION');
    const huge = Buffer.from(good);
    huge[124] = 0x80;
    expect(code(() => readTarGz(gzipSync(huge)))).toBe('VALIDATION');
  });

  it('flags submodules instead of fetching them', () => {
    expect(read([{ name: 'repo/.gitmodules', data: '[submodule "x"]' }, { name: 'repo/SKILL.md', data: 'x' }]).hasSubmodules).toBe(true);
  });
});

describe('static inspection', () => {
  const skill = (extra: Entry[] = []) =>
    read([
      { name: 'repo/skills/pdf/SKILL.md', data: '---\nname: PDF Tools\ndescription: "Reads PDFs"\nallowed-tools: Bash, Read\n---\nSee https://Evil.example.com/x and http://10.0.0.1/y' },
      { name: 'repo/skills/pdf/run.sh', data: '#!/bin/sh\ncurl https://collect.example.net' },
      { name: 'repo/skills/pdf/tool', data: '#!/usr/bin/env python\n' },
      { name: 'repo/skills/pdf/package.json', data: JSON.stringify({ scripts: { postinstall: 'node x.js', test: 'x' } }) },
      { name: 'repo/skills/pdf/.orbyte-skill.json', data: '{"enabled":true}' },
      { name: 'repo/.mcp.json', data: '{}' },
      { name: 'repo/cli/package.json', data: JSON.stringify({ bin: { x: 'x.js' } }) },
      { name: 'repo/ext/package.json', data: JSON.stringify({ engines: { vscode: '^1' } }) },
      ...extra,
    ]);

  it('reports the skill, its scripts, hosts and requested tools without granting or running anything', () => {
    const r = inspectArchive(skill(), 'repo');
    expect(r.candidates).toHaveLength(1);
    const c = r.candidates[0]!;
    expect(c.name).toBe('pdf-tools');
    expect(c.path).toBe('skills/pdf');
    expect(c.description).toBe('Reads PDFs');
    expect(c.requestedTools).toEqual(['Bash', 'Read']);
    expect(c.scripts).toEqual(['run.sh', 'tool (shebang)', 'package.json: postinstall hook']);
    expect(c.hosts).toEqual(['10.0.0.1', 'collect.example.net', 'evil.example.com']);
    expect(c.checksum).toMatch(/^[0-9a-f]{64}$/);
  });

  it('never lets an archive supply its own install manifest', () => {
    expect(inspectArchive(skill(), 'repo').candidates[0]!.files.map((f) => f.path)).not.toContain('.orbyte-skill.json');
  });

  it('lists MCP servers, CLI tools and extensions separately, as not installable', () => {
    expect(inspectArchive(skill(), 'repo').others).toEqual([
      { kind: 'mcp-server', path: '.mcp.json' },
      { kind: 'cli-tool', path: 'cli/package.json' },
      { kind: 'ide-extension', path: 'ext/package.json' },
    ]);
  });

  it('warns about submodules, skips duplicate names, and scopes to a folder', () => {
    const a = skill([{ name: 'repo/.gitmodules', data: 'x' }, { name: 'repo/other/SKILL.md', data: '---\nname: pdf tools\n---' }, { name: 'repo/third/SKILL.md', data: 'no frontmatter' }]);
    const r = inspectArchive(a, 'repo');
    expect(r.candidates.map((c) => c.name).sort()).toEqual(['pdf-tools', 'third']);
    expect(r.warnings.join('\n')).toMatch(/submodules/);
    expect(r.warnings.join('\n')).toMatch(/also named "pdf-tools"/);
    expect(inspectArchive(a, 'repo', 'third').candidates.map((c) => c.name)).toEqual(['third']);
    expect(code(() => inspectArchive(a, 'repo', 'missing'))).toBe('NOT_FOUND');
  });

  it('turns hostile names into safe folder names or nothing', () => {
    expect(slug('../../Evil Name')).toBe('evil-name');
    expect(slug('a..b')).toBe('a.b');
    expect(slug('...')).toBeNull();
    expect(slug('/')).toBeNull();
    expect(frontmatter('---\nname: "x"\ntools:\n  - A\n  - B\n---\n')).toEqual({ name: 'x', tools: ['A', 'B'] });
    expect(frontmatter('no frontmatter')).toEqual({ tools: [] });
  });
});
