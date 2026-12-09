// Phase 2 gate: Git status and diff against a real fixture repo; hostile repo config does not run.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createGit, parsePorcelainV2 } from '../../src/main/git';
import { which } from '../../src/main/process';
import { makeTempDir } from '../fixtures/temp-dirs';

const GIT = which('git');
let repo: string;
const g = (...args: string[]) => execFileSync(GIT!, ['-C', repo, ...args], { stdio: 'pipe' });

beforeEach(() => {
  repo = realpathSync.native(makeTempDir(join(tmpdir(), 'orbyte-git-')));
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

describe('parsePorcelainV2', () => {
  it('parses ordinary, renamed, unmerged and untracked records with spaces in names', () => {
    const out = [
      '# branch.oid abc',
      '# branch.head main',
      '1 .M N... 100644 100644 100644 a b src/a file.ts',
      '2 R. N... 100644 100644 100644 a b R100 src/new.ts',
      'src/old.ts',
      'u UU N... 100644 100644 100644 100644 a b c conflict.ts',
      '? notes/todo.md',
      '',
    ].join('\0');
    expect(parsePorcelainV2(out, '')).toEqual({
      isRepo: true,
      branch: 'main',
      files: [
        { path: 'src/a file.ts', index: '.', worktree: 'M' },
        { path: 'src/new.ts', index: 'R', worktree: '.' },
        { path: 'conflict.ts', index: 'U', worktree: 'U' },
        { path: 'notes/todo.md', index: '?', worktree: '?' },
      ],
    });
  });
  it('strips the workspace prefix when the workspace is a repo subfolder', () => {
    expect(parsePorcelainV2('? sub/a.ts\0? other.ts\0', 'sub/').files).toEqual([{ path: 'a.ts', index: '?', worktree: '?' }]);
  });
});

describe.runIf(GIT)('createGit against a real repo', () => {
  it('reports not-a-repo without throwing', async () => {
    expect(await createGit(repo).status()).toEqual({ isRepo: false, branch: null, files: [] });
  });

  it('shows a modified file in status and its diff', async () => {
    g('init', '-q', '-b', 'main');
    g('config', 'user.email', 't@example.com');
    g('config', 'user.name', 'T');
    writeFileSync(join(repo, 'a.txt'), 'one\n');
    g('add', '.');
    g('commit', '-q', '-m', 'init');
    writeFileSync(join(repo, 'a.txt'), 'one\ntwo\n');
    writeFileSync(join(repo, 'b.txt'), 'new\n');
    const git = createGit(repo);
    const s = await git.status();
    expect(s.branch).toBe('main');
    expect(s.files).toEqual([
      { path: 'a.txt', index: '.', worktree: 'M' },
      { path: 'b.txt', index: '?', worktree: '?' },
    ]);
    const d = await git.diff('a.txt');
    expect(d.diff).toContain('+two');
    expect(d.truncated).toBe(false);
  });

  it('does not run repo-configured fsmonitor, external diff or textconv, and treats pathspec magic literally', async () => {
    g('init', '-q');
    g('config', 'user.email', 't@example.com');
    g('config', 'user.name', 'T');
    const marker = join(repo, 'PWNED');
    const hook = `node -e "require('fs').writeFileSync(process.argv[1],'x')" "${marker.replace(/\\/g, '/')}"`;
    writeFileSync(join(repo, 'a.txt'), 'one\n');
    g('add', '.');
    g('commit', '-q', '-m', 'init');
    g('config', 'core.fsmonitor', hook);
    g('config', 'diff.external', hook);
    writeFileSync(join(repo, '.gitattributes'), '*.txt diff=evil\n');
    g('config', 'diff.evil.textconv', hook);
    writeFileSync(join(repo, 'a.txt'), 'one\ntwo\n');
    const git = createGit(repo);
    await git.status();
    const d = await git.diff('a.txt');
    expect(d.diff).toContain('+two');
    expect(existsSync(marker)).toBe(false);
    // Globs and pathspec magic never reach git: splitRelative rejects them; ':(literal)' is defence in depth.
    for (const bad of ['*.txt', ':(glob)*', '../x']) await expect(git.diff(bad)).rejects.toMatchObject({ code: 'PATH_REJECTED' });
  });

  it('scopes status to a workspace that is a subfolder of a repo', async () => {
    g('init', '-q');
    mkdirSync(join(repo, 'sub'));
    writeFileSync(join(repo, 'sub', 'in.txt'), 'x');
    writeFileSync(join(repo, 'out.txt'), 'x');
    expect((await createGit(join(repo, 'sub')).status()).files).toEqual([{ path: 'in.txt', index: '?', worktree: '?' }]);
  });

  it('reports a missing git binary', async () => {
    await expect(createGit(repo, null).status()).rejects.toMatchObject({ code: 'GIT_UNAVAILABLE' });
  });
});
