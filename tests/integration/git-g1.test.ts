// G1 gate: branches, fetch/pull/push, discard, amend, undo against throwaway repos and a local bare remote. No network.
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createGit, parseBranchHeaders, stripUrlCredentials } from '../../src/main/git';
import { which } from '../../src/main/process';
import { makeTempDir } from '../fixtures/temp-dirs';

const GIT = which('git');
let base: string;
let repo: string;
let bare: string;
let other: string;
const run = (cwd: string, ...a: string[]) =>
  execFileSync(GIT!, ['-C', cwd, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { stdio: 'pipe' }).toString();

beforeEach(() => {
  base = realpathSync.native(makeTempDir(join(tmpdir(), 'orbyte-g1-')));
  repo = join(base, 'repo');
  bare = join(base, 'remote.git');
  other = join(base, 'other');
  execFileSync(GIT!, ['init', '-q', '-b', 'main', repo]);
  execFileSync(GIT!, ['init', '-q', '--bare', '-b', 'main', bare]);
  writeFileSync(join(repo, 'a.txt'), 'one\n');
  run(repo, 'add', '.');
  run(repo, 'commit', '-q', '-m', 'first');
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe('pure helpers', () => {
  it('parses branch headers including ahead/behind and an initial repo', () => {
    const h = ['# branch.oid abc', '# branch.head main', '# branch.upstream origin/main', '# branch.ab +2 -3', ''].join('\0');
    expect(parseBranchHeaders(h)).toEqual({ branch: 'main', upstream: 'origin/main', ahead: 2, behind: 3, hasCommits: true });
    expect(parseBranchHeaders(['# branch.oid (initial)', '# branch.head main'].join('\0')).hasCommits).toBe(false);
    expect(parseBranchHeaders('# branch.head (detached)').branch).toBeNull();
  });
  it('treats an upstream that no longer exists on the remote ([gone], no branch.ab) as unpublished', () => {
    const h = ['# branch.oid abc', '# branch.head main', '# branch.upstream origin/main', ''].join('\0');
    expect(parseBranchHeaders(h).upstream).toBeNull();
  });
  it('strips credentials from remote URLs', () => {
    expect(stripUrlCredentials('https://user:tok@github.com/a/b.git')).toBe('https://github.com/a/b.git');
    expect(stripUrlCredentials('https://github.com/a/b.git')).toBe('https://github.com/a/b.git');
    expect(stripUrlCredentials('git@github.com:a/b.git')).toBe('git@github.com:a/b.git');
  });
});

describe('local git operations', () => {
  it('reports info, branches, switch and create', async () => {
    const g = createGit(repo, GIT);
    expect(await g.info()).toMatchObject({ isRepo: true, branch: 'main', hasCommits: true, remotes: [], ahead: 0, behind: 0 });
    await g.createBranch('feature/x');
    expect((await g.info()).branch).toBe('feature/x');
    expect((await g.branches()).map((b) => [b.name, b.current])).toEqual([['feature/x', true], ['main', false]]);
    await g.checkout('main');
    expect((await g.info()).branch).toBe('main');
  });

  it('rejects option-looking and malformed branch names', async () => {
    const g = createGit(repo, GIT);
    await expect(g.createBranch('--detach')).rejects.toThrow();
    await expect(g.createBranch('a..b')).rejects.toThrow();
    await expect(g.checkout('nope')).rejects.toThrow();
  });

  it('discards tracked changes and reports untracked paths without deleting them', async () => {
    const g = createGit(repo, GIT);
    writeFileSync(join(repo, 'a.txt'), 'changed\n');
    writeFileSync(join(repo, 'new.txt'), 'x\n');
    const r = await g.discard(['a.txt', 'new.txt']);
    expect(r).toEqual({ restored: 1, untracked: ['new.txt'] });
    expect(readFileSync(join(repo, 'a.txt'), 'utf8').replace(/\r/g, '')).toBe('one\n');
    expect(readFileSync(join(repo, 'new.txt'), 'utf8')).toBe('x\n');
  });

  it('amends the last commit message and undoes a commit keeping changes staged', async () => {
    const g = createGit(repo, GIT);
    await g.amend('renamed');
    expect(run(repo, 'log', '-1', '--format=%s').trim()).toBe('renamed');
    writeFileSync(join(repo, 'b.txt'), 'b\n');
    await g.stage(['b.txt']);
    await g.commit('second');
    await g.undoLastCommit();
    expect(run(repo, 'log', '-1', '--format=%s').trim()).toBe('renamed');
    expect(run(repo, 'diff', '--cached', '--name-only').trim()).toBe('b.txt');
  });

  it('undoes a root commit', async () => {
    const solo = join(base, 'solo');
    execFileSync(GIT!, ['init', '-q', '-b', 'main', solo]);
    writeFileSync(join(solo, 'f.txt'), 'f\n');
    run(solo, 'add', '.');
    run(solo, 'commit', '-q', '-m', 'root');
    const g = createGit(solo, GIT);
    await g.undoLastCommit();
    expect((await g.info()).hasCommits).toBe(false);
    expect(run(solo, 'diff', '--cached', '--name-only').trim()).toBe('f.txt');
  });
});

describe('remote operations (local bare remote)', () => {
  it('refuses to push without a remote, then pushes with upstream and tracks ahead/behind', async () => {
    const g = createGit(repo, GIT);
    await expect(g.push()).rejects.toThrow(/No remote/);
    run(repo, 'remote', 'add', 'origin', bare);
    await g.push();
    expect(await g.info()).toMatchObject({ upstream: 'origin/main', ahead: 0, behind: 0 });
    expect((await g.info()).remotes).toEqual([{ name: 'origin', url: bare }]);

    writeFileSync(join(repo, 'b.txt'), 'b\n');
    await g.stage(['b.txt']);
    await g.commit('second');
    expect(await g.info()).toMatchObject({ ahead: 1, behind: 0 });
    await g.push();
    expect(await g.info()).toMatchObject({ ahead: 0, behind: 0 });
  });

  it('fetch then pull fast-forwards, and a diverged branch fails without merging', async () => {
    const g = createGit(repo, GIT);
    run(repo, 'remote', 'add', 'origin', bare);
    await g.push();
    execFileSync(GIT!, ['clone', '-q', bare, other]);
    writeFileSync(join(other, 'c.txt'), 'c\n');
    run(other, 'add', '.');
    run(other, 'commit', '-q', '-m', 'remote change');
    run(other, 'push', '-q');

    await g.fetch();
    expect(await g.info()).toMatchObject({ behind: 1, ahead: 0 });
    await g.pull();
    expect(await g.info()).toMatchObject({ behind: 0, ahead: 0 });

    writeFileSync(join(repo, 'local.txt'), 'l\n');
    run(repo, 'add', '.');
    run(repo, 'commit', '-q', '-m', 'local');
    writeFileSync(join(other, 'd.txt'), 'd\n');
    run(other, 'add', '.');
    run(other, 'commit', '-q', '-m', 'remote 2');
    run(other, 'push', '-q');
    await g.fetch();
    const head = run(repo, 'rev-parse', 'HEAD');
    await expect(g.pull()).rejects.toThrow();
    expect(run(repo, 'rev-parse', 'HEAD')).toBe(head);
    await expect(g.push()).rejects.toThrow();
  });
});
