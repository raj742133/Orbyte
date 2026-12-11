// G3 gate: publish pieces against throwaway repos, a local bare remote and a faked GitHub REST. No network, no real token.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Fetch } from '../../src/main/github/auth';
import { createRepo, publish } from '../../src/main/github/publish';
import { createGit, preflightKind, TOKEN_ENV, TOKEN_HELPER } from '../../src/main/git';
import { which } from '../../src/main/process';
import { makeTempDir } from '../fixtures/temp-dirs';

const GIT = which('git');
const TOKEN = 'gho_' + 'b'.repeat(36);
let base: string;
let repo: string;
let bare: string;
const run = (cwd: string, ...a: string[]) =>
  execFileSync(GIT!, ['-C', cwd, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { stdio: 'pipe' }).toString();

beforeEach(() => {
  base = realpathSync.native(makeTempDir(join(tmpdir(), 'orbyte-g3-')));
  repo = join(base, 'repo');
  bare = join(base, 'remote.git');
  execFileSync(GIT!, ['init', '-q', '-b', 'main', repo]);
  execFileSync(GIT!, ['init', '-q', '--bare', '-b', 'main', bare]);
  writeFileSync(join(repo, 'a.txt'), 'one\n');
  run(repo, 'add', '.');
  run(repo, 'commit', '-q', '-m', 'first');
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const reply = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });
const okRepo = { html_url: 'https://github.com/octo/demo', clone_url: 'https://github.com/octo/demo.git', full_name: 'octo/demo' };

describe('preflight', () => {
  it('classifies risky tracked paths', () => {
    expect(preflightKind('node_modules/x/index.js')).toBe('node_modules');
    expect(preflightKind('pkg/node_modules/y.js')).toBe('node_modules');
    expect(preflightKind('.env')).toBe('env');
    expect(preflightKind('app/.env.production')).toBe('env');
    expect(preflightKind('.env.example')).toBeNull();
    expect(preflightKind('certs/server.key')).toBe('key');
    expect(preflightKind('src/index.ts')).toBeNull();
  });
  it('reports tracked secrets and dependencies, and nothing for a clean repo', async () => {
    const g = createGit(repo);
    expect(await g.preflight()).toEqual([]);
    mkdirSync(join(repo, 'node_modules', 'dep'), { recursive: true });
    writeFileSync(join(repo, 'node_modules', 'dep', 'i.js'), 'x');
    writeFileSync(join(repo, '.env'), 'A=1');
    run(repo, 'add', '-f', '.');
    const w = await g.preflight();
    expect(w).toEqual(expect.arrayContaining([{ kind: 'node_modules', path: 'node_modules' }, { kind: 'env', path: '.env' }]));
  });
});

describe('addRemote', () => {
  it('adds a github https remote, refuses an existing name and non-github URLs', async () => {
    const g = createGit(repo);
    await g.addRemote('origin', 'https://github.com/octo/demo.git');
    expect(await g.remotes()).toEqual([{ name: 'origin', url: 'https://github.com/octo/demo.git' }]);
    await expect(g.addRemote('origin', 'https://github.com/octo/other.git')).rejects.toThrow(/already exists/);
    expect((await g.remotes())[0]!.url).toBe('https://github.com/octo/demo.git');
    await expect(g.addRemote('up', 'https://evil.example/octo/demo.git')).rejects.toThrow(/github\.com/);
    await expect(g.addRemote('up', 'ext::sh -c id')).rejects.toThrow();
    await expect(g.addRemote('--bad', 'https://github.com/octo/demo.git')).rejects.toThrow(/Invalid remote name/);
  });
});

describe('token handling', () => {
  it('push with a token works and leaves it out of .git/config; argv carries only the variable name', async () => {
    run(repo, 'remote', 'add', 'origin', bare);
    const g = createGit(repo);
    await g.push(TOKEN);
    expect(run(bare, 'rev-parse', 'main').trim()).toBe(run(repo, 'rev-parse', 'main').trim());
    expect(readFileSync(join(repo, '.git', 'config'), 'utf8')).not.toContain(TOKEN);
    expect(TOKEN_HELPER.join(' ')).not.toContain(TOKEN);
    expect(TOKEN_HELPER.join(' ')).toContain(`$${TOKEN_ENV}`);
  });
  it('the helper config makes git supply the token only from the env, for github.com only', () => {
    const fill = (host: string, env: Record<string, string>) =>
      execFileSync(GIT!, ['-c', 'core.hooksPath=', ...TOKEN_HELPER, 'credential', 'fill'], {
        input: `protocol=https\nhost=${host}\npath=octo/demo.git\n\n`,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env },
        stdio: 'pipe',
      }).toString();
    const out = fill('github.com', { [TOKEN_ENV]: TOKEN });
    expect(out).toContain('username=x-access-token');
    expect(out).toContain(`password=${TOKEN}`);
    expect(() => fill('evil.example', { [TOKEN_ENV]: TOKEN })).toThrow(); // no helper for other hosts: git would prompt, which is disabled
  });
});

describe('createRepo (faked REST)', () => {
  const call = async (status: number, body: unknown) => {
    const seen: { url: string; body: string; auth: string }[] = [];
    const f: Fetch = async (url, init) => (seen.push({ url, body: init.body ?? '', auth: init.headers.Authorization ?? '' }), reply(status, body));
    return { seen, run: () => createRepo(f, TOKEN, { name: 'demo', private: true }) };
  };
  it('creates a private repo without auto_init and returns its urls', async () => {
    const c = await call(201, okRepo);
    expect(await c.run()).toEqual({ htmlUrl: okRepo.html_url, cloneUrl: okRepo.clone_url, fullName: 'octo/demo' });
    expect(c.seen[0]!.url).toBe('https://api.github.com/user/repos');
    expect(JSON.parse(c.seen[0]!.body)).toMatchObject({ name: 'demo', private: true, auto_init: false });
    expect(c.seen[0]!.body).not.toContain(TOKEN);
  });
  it('maps 422 name-taken, 403 and 401 to actionable messages, once each (no retry)', async () => {
    const taken = await call(422, { message: 'Repository creation failed.', errors: [{ message: 'name already exists on this account' }] });
    await expect(taken.run()).rejects.toThrow(/already exists on your account/);
    const org = await call(403, { message: 'Resource protected by organization SAML enforcement' });
    await expect(org.run()).rejects.toThrow(/organization/);
    const gone = await call(401, { message: 'Bad credentials' });
    await expect(gone.run()).rejects.toThrow(/sign in again/i);
    expect(taken.seen).toHaveLength(1);
    expect(org.seen).toHaveLength(1);
    expect(gone.seen).toHaveLength(1);
  });
  it('rejects bad names before any request and a hostile html_url', async () => {
    const c = await call(201, { ...okRepo, html_url: 'https://evil.example/x' });
    await expect(c.run()).rejects.toThrow(/unexpected response/);
    const f: Fetch = async () => {
      throw new Error('should not be called');
    };
    await expect(createRepo(f, TOKEN, { name: '../x', private: true })).rejects.toThrow(/Repository name/);
  });
});

describe('publish orchestration', () => {
  const fakeGit = (opts: { origin?: boolean; commits?: boolean; pushFails?: boolean } = {}) => {
    const log: string[] = [];
    const git = {
      info: async () => ({ isRepo: true, branch: 'main', upstream: null, ahead: 0, behind: 0, hasCommits: opts.commits ?? true, remotes: [] }),
      remotes: async () => (opts.origin ? [{ name: 'origin', url: 'https://github.com/a/b.git' }] : []),
      addRemote: async (n: string, u: string) => void log.push(`addRemote ${n} ${u}`),
      push: async (t?: string) => {
        log.push(`push ${t === TOKEN ? 'with-token' : 'no-token'}`);
        if (opts.pushFails) throw new Error('boom');
        return 'ok';
      },
    };
    return { git: git as unknown as Parameters<typeof publish>[0]['git'], log };
  };
  const deps = (g: ReturnType<typeof fakeGit>, yes: boolean, requests: string[]) => ({
    git: g.git,
    fetch: (async (url) => (requests.push(url), reply(201, okRepo))) as Fetch,
    token: async () => TOKEN,
    confirm: async () => yes,
  });

  it('confirm → create → addRemote → push with token, in that order', async () => {
    const g = fakeGit();
    const req: string[] = [];
    const r = await publish(deps(g, true, req), { name: 'demo', private: true });
    expect(r).toEqual({ ok: true, cancelled: false, url: okRepo.html_url });
    expect(req).toEqual(['https://api.github.com/user/repos']);
    expect(g.log).toEqual([`addRemote origin ${okRepo.clone_url}`, 'push with-token']);
  });
  it('declined confirmation creates nothing', async () => {
    const g = fakeGit();
    const req: string[] = [];
    expect(await publish(deps(g, false, req), { name: 'demo', private: true })).toMatchObject({ cancelled: true, url: null });
    expect(req).toEqual([]);
    expect(g.log).toEqual([]);
  });
  it('never replaces an existing origin and needs a commit', async () => {
    const req: string[] = [];
    await expect(publish(deps(fakeGit({ origin: true }), true, req), { name: 'demo', private: true })).rejects.toThrow(/already has an "origin"/);
    await expect(publish(deps(fakeGit({ commits: false }), true, req), { name: 'demo', private: true })).rejects.toThrow(/Commit something/);
    expect(req).toEqual([]);
  });
  it('a failed push after creation says what exists and how to retry', async () => {
    const g = fakeGit({ pushFails: true });
    await expect(publish(deps(g, true, []), { name: 'demo', private: true })).rejects.toThrow(/Created octo\/demo.*push failed.*Publish Branch again/s);
  });
});
