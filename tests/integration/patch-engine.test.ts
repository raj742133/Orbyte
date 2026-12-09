// Phase 4 gate: no disk change pre-approval; stale patch blocked. Real files in a temp workspace.
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createWorkspace } from '../../src/main/workspace';
import { createWorkspacePolicy, openWorkspaceRoot } from '../../src/main/fs-policy';
import { applySearchReplace, createPatchEngine, makeDiff } from '../../src/main/patch/engine';
import { makeTempDir } from '../fixtures/temp-dirs';

async function setup(files: Record<string, string>) {
  const dir = makeTempDir(join(tmpdir(), 'orbyte-patch-'));
  for (const [n, c] of Object.entries(files)) writeFileSync(join(dir, n), c);
  const root = await openWorkspaceRoot(dir);
  const ws = createWorkspace(createWorkspacePolicy(root));
  return { dir, ws, engine: createPatchEngine(ws) };
}
const read = (dir: string, n: string) => readFileSync(join(dir, n), 'utf8');

describe('applySearchReplace', () => {
  it('exact unique match replaces', () => expect(applySearchReplace('a\nb\nc', 'b', 'X')).toBe('a\nX\nc'));
  it('ambiguous match is rejected', () => expect(() => applySearchReplace('a\na', 'a', 'X')).toThrow(/ambiguous/));
  it('missing match is rejected', () => expect(() => applySearchReplace('a', 'zzz', 'X')).toThrow(/not found/));
  it('empty search is rejected', () => expect(() => applySearchReplace('a', '', 'X')).toThrow(/empty/));
  it('fallback tolerates trailing whitespace and CRLF only', () => {
    expect(applySearchReplace('x\r\nfoo  \r\nbar\r\ny', 'foo\nbar', 'Z')).toBe('x\nZ\ny');
    expect(() => applySearchReplace('foo bar', 'foo  bar', 'Z')).toThrow(/not found/); // inner whitespace is not fuzzy
  });
  it('an exact match wins over fallback candidates', () => expect(applySearchReplace('a \nb\na\nb', 'a\nb', 'X')).toBe('a \nb\nX'));
  it('fallback ambiguity is rejected', () => expect(() => applySearchReplace('a \nb\na \nb', 'a\nb', 'X')).toThrow(/ambiguous/));
});

describe('makeDiff', () => {
  it('marks added, removed and context lines', () => {
    const d = makeDiff('f.txt', 'a\nb\nc', 'a\nX\nc');
    expect(d.split('\n')).toEqual(['--- a/f.txt', '+++ b/f.txt', ' a', '+X', '-b', ' c']);
  });
});

describe('patch engine', () => {
  it('prepare and approve change nothing on disk; apply writes only after approval', async () => {
    const { dir, engine } = await setup({ 'f.txt': 'one\ntwo\n' });
    const mtime = statSync(join(dir, 'f.txt')).mtimeMs;
    const p = await engine.prepare({ path: 'f.txt', search: 'two', replace: '2' });
    expect(p.diff).toContain('+2');
    expect(read(dir, 'f.txt')).toBe('one\ntwo\n');
    expect(statSync(join(dir, 'f.txt')).mtimeMs).toBe(mtime);
    await expect(engine.apply(p.id)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' }); // still pending
    expect(read(dir, 'f.txt')).toBe('one\ntwo\n');
    engine.approve(p.id);
    expect(read(dir, 'f.txt')).toBe('one\ntwo\n'); // approval alone does not write
    expect((await engine.apply(p.id)).state).toBe('applied');
    expect(read(dir, 'f.txt')).toBe('one\n2\n');
  });

  it('a new file in a missing folder creates the folders on apply, and only then (diagram in docs/)', async () => {
    const { dir, engine } = await setup({});
    const p = await engine.prepare({ path: 'docs/deep/arch.excalidraw', search: '', replace: '{"type":"excalidraw"}' });
    expect(() => statSync(join(dir, 'docs'))).toThrow(); // nothing on disk before approval
    engine.approve(p.id);
    expect((await engine.apply(p.id)).state).toBe('applied');
    expect(read(dir, 'docs/deep/arch.excalidraw')).toBe('{"type":"excalidraw"}');
  });

  it('a new file cannot escape the workspace through created folders', async () => {
    const { engine } = await setup({});
    await expect(engine.prepare({ path: '../outside/x.txt', search: '', replace: 'x' })).rejects.toBeDefined();
  });

  it('a rejected patch can never be applied or approved', async () => {
    const { dir, engine } = await setup({ 'f.txt': 'a' });
    const p = await engine.prepare({ path: 'f.txt', search: 'a', replace: 'b' });
    engine.reject(p.id);
    await expect(engine.apply(p.id)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(() => engine.approve(p.id)).toThrow(/rejected/);
    expect(read(dir, 'f.txt')).toBe('a');
  });

  it('a stale patch is blocked and the newer user edit survives', async () => {
    const { dir, engine } = await setup({ 'f.txt': 'a\nb' });
    const p = await engine.prepare({ path: 'f.txt', search: 'b', replace: 'B' });
    engine.approve(p.id);
    writeFileSync(join(dir, 'f.txt'), 'a\nb\nuser edit');
    await expect(engine.apply(p.id)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(read(dir, 'f.txt')).toBe('a\nb\nuser edit');
    expect(engine.get(p.id).state).toBe('failed');
  });

  it('apply cannot run twice', async () => {
    const { engine } = await setup({ 'f.txt': 'a' });
    const p = await engine.prepare({ path: 'f.txt', search: 'a', replace: 'b' });
    engine.approve(p.id);
    await engine.apply(p.id);
    await expect(engine.apply(p.id)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });

  it('preserves CRLF line endings', async () => {
    const { dir, engine } = await setup({ 'f.txt': 'a\r\nb\r\n' });
    const p = await engine.prepare({ path: 'f.txt', search: 'b', replace: 'B' });
    engine.approve(p.id);
    await engine.apply(p.id);
    expect(readFileSync(join(dir, 'f.txt')).toString()).toBe('a\r\nB\r\n');
  });

  it('preserves a UTF-8 BOM', async () => {
    const { dir, engine } = await setup({});
    writeFileSync(join(dir, 'bom.txt'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('hi')]));
    const p = await engine.prepare({ path: 'bom.txt', search: 'hi', replace: 'yo' });
    engine.approve(p.id);
    await engine.apply(p.id);
    expect([...readFileSync(join(dir, 'bom.txt')).subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
  });

  it('create: needs an absent file; refuses to overwrite', async () => {
    const { dir, engine } = await setup({ 'f.txt': 'x' });
    await expect(engine.prepare({ path: 'f.txt', search: '', replace: 'y' })).rejects.toMatchObject({ code: 'CONFLICT' });
    const p = await engine.prepare({ path: 'new.txt', search: '', replace: 'hello' });
    expect(() => readFileSync(join(dir, 'new.txt'))).toThrow();
    engine.approve(p.id);
    await engine.apply(p.id);
    expect(read(dir, 'new.txt')).toBe('hello');
  });

  it('create is stale-blocked if the file appeared after prepare', async () => {
    const { dir, engine } = await setup({});
    const p = await engine.prepare({ path: 'new.txt', search: '', replace: 'mine' });
    engine.approve(p.id);
    writeFileSync(join(dir, 'new.txt'), 'theirs');
    await expect(engine.apply(p.id)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(read(dir, 'new.txt')).toBe('theirs');
  });

  it('workspace policy still applies: traversal and unknown ids are rejected', async () => {
    const { engine } = await setup({});
    await expect(engine.prepare({ path: '../escape.txt', search: '', replace: 'x' })).rejects.toMatchObject({ code: 'PATH_REJECTED' });
    expect(() => engine.approve('nope')).toThrow(/not found/);
  });

  it('binary files are refused', async () => {
    const { dir, engine } = await setup({});
    writeFileSync(join(dir, 'b.bin'), Buffer.from([1, 0, 2, 0, 3]));
    await expect(engine.prepare({ path: 'b.bin', search: 'x', replace: 'y' })).rejects.toMatchObject({ code: 'BINARY' });
  });
});

describe('per-change accept', () => {
  it('writes only the kept change blocks', async () => {
    const { dir, engine } = await setup({ 'a.txt': 'one\ntwo\nthree\nfour\nfive\n' });
    const p = await engine.prepare({ path: 'a.txt', search: 'one\ntwo\nthree\nfour\nfive\n', replace: 'ONE\ntwo\nthree\nfour\nFIVE\n' });
    engine.narrow(p.id, [1]);
    engine.approve(p.id);
    await engine.apply(p.id);
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('one\ntwo\nthree\nfour\nFIVE\n');
  });
});
