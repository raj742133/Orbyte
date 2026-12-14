// GitLens blame and Git Graph log against a throwaway repo with a branch and a merge. No network.
import { execFileSync } from 'node:child_process';
import { appendFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createGit } from '../../src/main/git';
import { which } from '../../src/main/process';
import { makeTempDir } from '../fixtures/temp-dirs';

const GIT = which('git');
const run = (cwd: string, ...a: string[]) =>
  execFileSync(GIT!, ['-C', cwd, '-c', 'user.name=Ada', '-c', 'user.email=a@example.invalid', '-c', 'commit.gpgsign=false', ...a], { stdio: 'pipe' }).toString();

describe.skipIf(!GIT)('git blame and graph', () => {
  it('blames committed and uncommitted lines and graphs a merge', async () => {
    const repo = realpathSync.native(makeTempDir(join(tmpdir(), 'orbyte-gitext-')));
    execFileSync(GIT!, ['init', '-q', '-b', 'main', repo]);
    writeFileSync(join(repo, 'a.txt'), 'one\n');
    run(repo, 'add', '.');
    run(repo, 'commit', '-q', '-m', 'First line');
    run(repo, 'checkout', '-q', '-b', 'feature');
    writeFileSync(join(repo, 'b.txt'), 'b\n');
    run(repo, 'add', '.');
    run(repo, 'commit', '-q', '-m', 'Feature work');
    run(repo, 'checkout', '-q', 'main');
    appendFileSync(join(repo, 'a.txt'), 'two\n');
    run(repo, 'commit', '-q', '-am', 'Second line');
    run(repo, 'merge', '-q', '--no-ff', '-m', 'Merge feature', 'feature');
    appendFileSync(join(repo, 'a.txt'), 'three\n');

    const git = createGit(repo, GIT);
    expect(await git.blame('a.txt', 1)).toMatchObject({ author: 'Ada', summary: 'First line', uncommitted: false });
    expect(await git.blame('a.txt', 2)).toMatchObject({ summary: 'Second line' });
    expect(await git.blame('a.txt', 3)).toMatchObject({ uncommitted: true });
    expect(await git.blame('missing.txt', 1)).toBeNull();
    await expect(git.blame('../x', 1)).rejects.toThrow();

    const graph = await git.graph();
    expect(graph.map((c) => c.subject)).toEqual(expect.arrayContaining(['Merge feature', 'Feature work', 'Second line', 'First line']));
    expect(graph[0]!.parents).toHaveLength(2);
    expect(graph[0]!.refs).toContain('HEAD → main');
  });
});
