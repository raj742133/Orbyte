// G5: pull request and issue REST client against a faked fetch. No network, no real token.
import { describe, expect, it, vi } from 'vitest';
import type { Git } from '../../src/main/git';
import { createPull, githubError, listIssues, listPulls, listRepos, originRepo, parseGithubRemote } from '../../src/main/github/pulls';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const fakeGit = (o: { branch?: string | null; upstream?: string | null; ahead?: number; url?: string | null } = {}) =>
  ({
    info: async () => ({ branch: o.branch === undefined ? 'feat' : o.branch, upstream: o.upstream === undefined ? 'origin/feat' : o.upstream, ahead: o.ahead ?? 0, behind: 0, hasCommits: true }),
    remotes: async () => (o.url === null ? [] : [{ name: 'origin', url: o.url ?? 'https://github.com/me/proj.git' }]),
  }) as unknown as Git;

describe('parseGithubRemote', () => {
  it('accepts github https and ssh urls only', () => {
    expect(parseGithubRemote('https://github.com/me/proj.git')).toEqual({ owner: 'me', repo: 'proj' });
    expect(parseGithubRemote('https://github.com/me/proj')).toEqual({ owner: 'me', repo: 'proj' });
    expect(parseGithubRemote('git@github.com:me/proj.git')).toEqual({ owner: 'me', repo: 'proj' });
    expect(parseGithubRemote('https://evil.example/me/proj')).toBeNull();
    expect(parseGithubRemote('https://github.com.evil.example/me/proj')).toBeNull();
    expect(parseGithubRemote('https://github.com/me/proj/../x')).toBeNull();
  });
  it('refuses a folder with no github origin', async () => {
    await expect(originRepo(fakeGit({ url: null }))).rejects.toThrow(/no github\.com "origin"/);
    await expect(originRepo(fakeGit({ url: 'https://gitlab.com/a/b' }))).rejects.toThrow(/no github\.com "origin"/);
  });
});

describe('lists', () => {
  it('maps pulls, drops items without a github link, sends the token only in the header', async () => {
    const f = vi.fn(async () => json(200, [
      { number: 3, title: 'T', user: { login: 'bob' }, draft: true, head: { ref: 'f' }, base: { ref: 'main' }, html_url: 'https://github.com/me/proj/pull/3' },
      { number: 4, title: 'bad', html_url: 'javascript:alert(1)' },
    ]));
    const r = await listPulls(f as never, 'tok', { owner: 'me', repo: 'proj' });
    expect(r).toEqual({ items: [{ number: 3, title: 'T', author: 'bob', draft: true, head: 'f', base: 'main', url: 'https://github.com/me/proj/pull/3' }], more: false });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.github.com/repos/me/proj/pulls?state=open&per_page=30&page=1');
    expect(url).not.toContain('tok');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok');
  });
  it('filters pull requests out of the issue list', async () => {
    const f = async () => json(200, [
      { number: 1, title: 'bug', user: { login: 'a' }, labels: [{ name: 'x' }], html_url: 'https://github.com/me/proj/issues/1' },
      { number: 2, title: 'pr', pull_request: {}, html_url: 'https://github.com/me/proj/pull/2' },
    ]);
    expect(await listIssues(f as never, 't', { owner: 'me', repo: 'proj' })).toEqual({ items: [{ number: 1, title: 'bug', author: 'a', labels: ['x'], url: 'https://github.com/me/proj/issues/1' }], more: false });
  });
  it('pages: requests the given page and reports whether a full page came back', async () => {
    const full = Array.from({ length: 30 }, (_, n) => ({ number: n + 1, title: 't', html_url: `https://github.com/me/proj/pull/${n + 1}` }));
    const f = vi.fn(async () => json(200, full));
    const r = await listPulls(f as never, 'tok', { owner: 'me', repo: 'proj' }, 2);
    expect(r.more).toBe(true);
    expect((f.mock.calls[0] as unknown as [string])[0]).toContain('per_page=30&page=2');
  });
  it('maps errors to actionable messages', async () => {
    await expect(listPulls((async () => json(401, {})) as never, 't', { owner: 'a', repo: 'b' })).rejects.toThrow(/Sign out and sign in/);
    await expect(listIssues((async () => json(404, {})) as never, 't', { owner: 'a', repo: 'b' })).rejects.toThrow(/private/);
    expect(githubError(403, { message: 'rate limit' }, 'x').message).toMatch(/rate limit/);
  });
});

describe('createPull', () => {
  const ok = (calls: string[]) =>
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      return url.endsWith('/pulls') ? json(201, { html_url: 'https://github.com/me/proj/pull/9' }) : json(200, { default_branch: 'main' });
    });
  const deps = (git: Git, fetch: unknown, yes = true) => ({ git, fetch: fetch as never, token: async () => 'tok', confirm: vi.fn(async () => yes) });

  it('asks first, then opens the PR against the default branch', async () => {
    const calls: string[] = [];
    const d = deps(fakeGit(), ok(calls));
    const r = await createPull(d, { title: 'Hello', body: 'b', draft: false });
    expect(r).toEqual({ ok: true, cancelled: false, url: 'https://github.com/me/proj/pull/9' });
    expect(d.confirm).toHaveBeenCalledOnce();
    expect(calls).toEqual(['GET https://api.github.com/repos/me/proj', 'POST https://api.github.com/repos/me/proj/pulls']);
  });
  it('sends nothing when the user declines', async () => {
    const calls: string[] = [];
    const r = await createPull(deps(fakeGit(), ok(calls), false), { title: 'x', draft: true });
    expect(r).toEqual({ ok: true, cancelled: true, url: null });
    expect(calls.some((c) => c.startsWith('POST'))).toBe(false);
  });
  it('refuses before any network call when the branch is not pushed, is ahead, or is the default', async () => {
    const calls: string[] = [];
    await expect(createPull(deps(fakeGit({ upstream: null }), ok(calls)), { title: 'x', draft: false })).rejects.toThrow(/Push this branch/);
    await expect(createPull(deps(fakeGit({ ahead: 2 }), ok(calls)), { title: 'x', draft: false })).rejects.toThrow(/Push first/);
    await expect(createPull(deps(fakeGit({ branch: null }), ok(calls)), { title: 'x', draft: false })).rejects.toThrow(/branch/);
    expect(calls).toEqual([]);
    await expect(createPull(deps(fakeGit({ branch: 'main' }), ok(calls)), { title: 'x', draft: false })).rejects.toThrow(/default branch/);
    expect(calls.some((c) => c.startsWith('POST'))).toBe(false);
  });
  it('reports a duplicate PR and never retries', async () => {
    const f = vi.fn(async (url: string) => (url.endsWith('/pulls') ? json(422, { message: 'Validation Failed', errors: [{ message: 'A pull request already exists for me:feat' }] }) : json(200, { default_branch: 'main' })));
    await expect(createPull(deps(fakeGit(), f), { title: 'x', draft: false })).rejects.toThrow(/already exists/);
    expect(f.mock.calls.filter(([u]) => String(u).endsWith('/pulls'))).toHaveLength(1);
  });
  it('rejects a non-github link in the response', async () => {
    const f = async (url: string) => (url.endsWith('/pulls') ? json(201, { html_url: 'https://evil.example/x' }) : json(200, { default_branch: 'main' }));
    await expect(createPull(deps(fakeGit(), f), { title: 'x', draft: false })).rejects.toThrow(/unexpected response/);
  });
});

describe('openUrl contract', () => {
  it('accepts only github.com pull request and issue pages', async () => {
    const { GithubOpenUrlRequest } = await import('../../src/shared/schemas/github');
    const ok = (url: string) => GithubOpenUrlRequest.safeParse({ url }).success;
    expect(ok('https://github.com/me/proj/pull/3')).toBe(true);
    expect(ok('https://github.com/me/proj/issues/12')).toBe(true);
    expect(ok('https://github.com.evil.io/me/proj/pull/3')).toBe(false);
    expect(ok('http://github.com/me/proj/pull/3')).toBe(false);
    expect(ok('https://github.com/me/proj/pull/3?x=1')).toBe(false);
    expect(ok('file:///c:/windows/system32/calc.exe')).toBe(false);
  });
});

describe('listRepos', () => {
  it('maps repositories, drops non-github links, and keeps the token in the header only', async () => {
    const f = vi.fn(async () => json(200, [
      { full_name: 'me/a', html_url: 'https://github.com/me/a', private: true, description: 'desc' },
      { full_name: 'me/b', html_url: 'https://evil.example/me/b' },
    ]));
    const r = await listRepos(f as never, 'tok');
    expect(r.items).toEqual([{ fullName: 'me/a', url: 'https://github.com/me/a', isPrivate: true, description: 'desc' }]);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).not.toContain('tok');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok');
  });
  it('rejects a non-array response', async () => {
    await expect(listRepos((async () => json(200, { message: 'x' })) as never, 't')).rejects.toThrow(/unexpected repository list/);
  });
});
