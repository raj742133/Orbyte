// G4 gate: history, stash, conflict resolution and clone guards against throwaway repos. No network.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cloneRepo, createGit } from '../../src/main/git';
import { which } from '../../src/main/process';
import { makeTempDir } from '../fixtures/temp-dirs';

const GIT = which('git')!;
let base: string;
let repo: string;
const run = (...a: string[]) => execFileSync(GIT, ['-C', repo, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], { stdio: 'pipe' }).toString();
const commitFile = (name: string, body: string, msg: string) => (writeFileSync(join(repo, name), body), run('add', '.'), run('commit', '-q', '-m', msg));

beforeEach(() => {
  base = realpathSync.native(makeTempDir(join(tmpdir(), 'orbyte-g4-')));
  repo = join(base, 'repo');
  execFileSync(GIT, ['init', '-q', '-b', 'main', repo]);
  execFileSync(GIT, ['-C', repo, 'config', 'core.autocrlf', 'false']);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe('history', () => {
  it('is empty before the first commit, then newest first with author and subject', async () => {
    const g = createGit(repo);
    expect(await g.log()).toEqual([]);
    commitFile('a.txt', 'one\n', 'first');
    commitFile('a.txt', 'two\n', 'second; with "quotes"');
    const l = await g.log();
    expect(l.map((c) => c.subject)).toEqual(['second; with "quotes"', 'first']);
    expect(l[0]).toMatchObject({ author: 'T' });
    expect(l[0]!.hash).toMatch(/^[0-9a-f]{40}$/);
    expect(await g.log(1)).toHaveLength(1);
  });
  it('shows one commit patch and rejects anything that is not a hex id', async () => {
    const g = createGit(repo);
    commitFile('a.txt', 'one\n', 'first');
    const d = await g.show((await g.log())[0]!.hash);
    expect(d.diff).toContain('+one');
    expect(d.truncated).toBe(false);
    await expect(g.show('--output=x')).rejects.toThrow(/Invalid commit id/);
    await expect(g.show('HEAD')).rejects.toThrow(/Invalid commit id/);
  });
});

describe('stash', () => {
  it('stashes tracked and untracked changes, lists, pops, and drops', async () => {
    const g = createGit(repo);
    commitFile('a.txt', 'one\n', 'first');
    writeFileSync(join(repo, 'a.txt'), 'changed\n');
    writeFileSync(join(repo, 'new.txt'), 'n\n');
    await g.stashPush('wip');
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('one\n');
    expect(existsSync(join(repo, 'new.txt'))).toBe(false);
    const list = await g.stashList();
    expect(list).toHaveLength(1);
    expect(list[0]!.message).toContain('wip');
    await g.stashPop(0);
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('changed\n');
    expect(existsSync(join(repo, 'new.txt'))).toBe(true);
    expect(await g.stashList()).toEqual([]);
    writeFileSync(join(repo, 'a.txt'), 'again\n');
    await g.stashPush();
    await g.stashDrop(0);
    expect(await g.stashList()).toEqual([]);
    await expect(g.stashPop(-1)).rejects.toThrow(/Invalid stash index/);
  });
});

describe('conflicts', () => {
  const makeConflict = () => {
    commitFile('c.txt', 'base\n', 'base');
    run('switch', '-q', '-c', 'feature');
    commitFile('c.txt', 'theirs\n', 'feature change');
    run('switch', '-q', 'main');
    commitFile('c.txt', 'ours\n', 'main change');
    try {
      run('merge', 'feature');
    } catch {
      /* conflict expected */
    }
  };
  it('takes ours or theirs for an unmerged file and stages it', async () => {
    const g = createGit(repo);
    makeConflict();
    expect((await g.status()).files.find((f) => f.path === 'c.txt')).toMatchObject({ index: 'U', worktree: 'U' });
    await g.resolveConflict('c.txt', 'theirs');
    expect(readFileSync(join(repo, 'c.txt'), 'utf8')).toBe('theirs\n');
    expect((await g.status()).files.find((f) => f.path === 'c.txt')).toMatchObject({ index: 'M', worktree: '.' });
  });
  it('refuses a file with no conflict and a traversal path', async () => {
    const g = createGit(repo);
    makeConflict();
    writeFileSync(join(repo, 'plain.txt'), 'p\n');
    await expect(g.resolveConflict('plain.txt', 'ours')).rejects.toThrow(/no merge conflict/);
    await expect(g.resolveConflict('../x', 'ours')).rejects.toThrow();
  });
});

describe('clone guards', () => {
  it('accepts only github https urls and an unused destination, before running git', async () => {
    await expect(cloneRepo('https://evil.example/a/b', join(base, 'x'))).rejects.toThrow(/github\.com/);
    await expect(cloneRepo('ext::sh -c id', join(base, 'x'))).rejects.toThrow(/github\.com/);
    await expect(cloneRepo('file:///etc', join(base, 'x'))).rejects.toThrow(/github\.com/);
    await expect(cloneRepo('https://github.com/o/r', repo)).rejects.toThrow(/already exists/);
  });
});
