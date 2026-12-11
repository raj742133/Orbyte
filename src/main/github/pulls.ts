// G5: list open pull requests and issues, and open a pull request, through the REST API (main only, injected fetch).
// Everything GitHub returns (titles, bodies, names) is untrusted text: only plain strings and validated github.com links leave this file.
import { AppError } from '../errors';
import type { Git } from '../git';
import type { Fetch } from './auth';

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '');

export interface RepoRef {
  owner: string;
  repo: string;
}
export interface PullItem {
  number: number;
  title: string;
  author: string;
  draft: boolean;
  head: string;
  base: string;
  url: string;
}
export interface IssueItem {
  number: number;
  title: string;
  author: string;
  labels: string[];
  url: string;
}

/** Owner and repo of a github.com https or ssh remote URL, or null for anything else. */
export function parseGithubRemote(url: string): RepoRef | null {
  const m = /^(?:https:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? { owner: m[1]!, repo: m[2]! } : null;
}

export async function originRepo(git: Git): Promise<RepoRef> {
  const o = (await git.remotes()).find((r) => r.name === 'origin');
  const ref = o ? parseGithubRemote(o.url) : null;
  if (!ref) throw new AppError('VALIDATION', 'This folder has no github.com "origin" remote. Publish it to GitHub first.');
  return ref;
}

export function githubError(status: number, body: Record<string, unknown>, what: string): AppError {
  const msg = typeof body.message === 'string' ? body.message.slice(0, 200) : '';
  if (status === 401) return new AppError('PERMISSION_DENIED', 'GitHub rejected the saved sign-in. Sign out and sign in again in Settings.');
  if (status === 403 || status === 429) return new AppError('PERMISSION_DENIED', `GitHub refused ${what} (${msg || 'forbidden'}). You may lack access, hit a rate limit, or an organization may require SSO authorization.`);
  if (status === 404) return new AppError('INTERNAL', `GitHub could not find that repository while ${what}. It may be private and your sign-in cannot see it, or it was renamed.`);
  if (status === 422) return new AppError('VALIDATION', `GitHub rejected the request: ${msg || 'validation failed'}${/already exists/i.test(JSON.stringify(body.errors ?? '')) ? ' (a pull request for this branch already exists)' : ''}`);
  return new AppError('INTERNAL', `GitHub returned ${status} while ${what}.`);
}

async function call(fetch: Fetch, token: string, path: string, what: string, init?: { method: string; body: string }): Promise<unknown> {
  const res = await fetch(`https://api.github.com${path}`, {
    method: init?.method ?? 'GET',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'Orbyte-IDE', ...(init ? { 'Content-Type': 'application/json' } : {}) },
    ...(init ? { body: init.body } : {}),
    signal: AbortSignal.timeout(20_000),
  });
  const json: unknown = await res.json().catch(() => ({}));
  if (!res.ok) throw githubError(res.status, rec(json), what);
  return json;
}

const link = (v: unknown): string => {
  const s = typeof v === 'string' ? v : '';
  return s.startsWith('https://github.com/') ? s : '';
};

const PER_PAGE = 30;

/** The signed-in user's repositories, most recently pushed first (clone picker). */
export async function listRepos(fetch: Fetch, token: string): Promise<{ items: { fullName: string; url: string; isPrivate: boolean; description: string }[] }> {
  const j = await call(fetch, token, '/user/repos?sort=pushed&per_page=100&affiliation=owner,collaborator,organization_member', 'listing repositories');
  if (!Array.isArray(j)) throw new AppError('INTERNAL', 'GitHub returned an unexpected repository list.');
  const items = j.map(rec).flatMap((r) => {
    const url = link(r.html_url);
    const fullName = str(r.full_name, 200);
    return url && fullName ? [{ fullName, url, isPrivate: r.private === true, description: str(r.description, 200) }] : [];
  });
  return { items };
}

export async function listPulls(fetch: Fetch, token: string, r: RepoRef, page = 1): Promise<{ items: PullItem[]; more: boolean }> {
  const j = await call(fetch, token, `/repos/${r.owner}/${r.repo}/pulls?state=open&per_page=${PER_PAGE}&page=${page}`, 'listing pull requests');
  if (!Array.isArray(j)) throw new AppError('INTERNAL', 'GitHub returned an unexpected pull request list.');
  const items = j.map(rec).flatMap((p) => {
    const url = link(p.html_url);
    return typeof p.number === 'number' && url
      ? [{ number: p.number, title: str(p.title, 300), author: str(rec(p.user).login, 80), draft: p.draft === true, head: str(rec(p.head).ref, 200), base: str(rec(p.base).ref, 200), url }]
      : [];
  });
  return { items, more: j.length >= PER_PAGE };
}

export async function listIssues(fetch: Fetch, token: string, r: RepoRef, page = 1): Promise<{ items: IssueItem[]; more: boolean }> {
  const j = await call(fetch, token, `/repos/${r.owner}/${r.repo}/issues?state=open&per_page=${PER_PAGE}&page=${page}`, 'listing issues');
  if (!Array.isArray(j)) throw new AppError('INTERNAL', 'GitHub returned an unexpected issue list.');
  const items = j.map(rec).flatMap((i) => {
    const url = link(i.html_url);
    if (i.pull_request !== undefined || typeof i.number !== 'number' || !url) return [];
    const labels = Array.isArray(i.labels) ? i.labels.map((l) => str(rec(l).name, 50)).filter(Boolean) : [];
    return [{ number: i.number, title: str(i.title, 300), author: str(rec(i.user).login, 80), labels, url }];
  });
  return { items, more: j.length >= PER_PAGE }; // raw count: the issues endpoint also returns pull requests, filtered out above
}

export interface CreatePullArgs {
  title: string;
  body?: string | undefined;
  draft: boolean;
}
export interface CreatePullDeps {
  git: Git;
  fetch: Fetch;
  token: () => Promise<string>;
  confirm: (message: string, detail: string) => Promise<boolean>;
}

/** Opens a PR from the current branch into the repository's default branch. The branch must already be pushed. No retry: a repeat could open two. */
export async function createPull(d: CreatePullDeps, a: CreatePullArgs): Promise<{ ok: true; cancelled: true; url: null } | { ok: true; cancelled: false; url: string }> {
  const info = await d.git.info();
  if (!info.branch) throw new AppError('VALIDATION', 'Switch to a branch before opening a pull request.');
  if (!info.upstream) throw new AppError('VALIDATION', 'Push this branch to GitHub first (Publish or Push).');
  if (info.ahead > 0) throw new AppError('VALIDATION', 'This branch has commits GitHub does not have yet. Push first.');
  const r = await originRepo(d.git);
  const token = await d.token();
  const meta = rec(await call(d.fetch, token, `/repos/${r.owner}/${r.repo}`, 'reading the repository'));
  const base = str(meta.default_branch, 200);
  if (!base) throw new AppError('INTERNAL', 'GitHub did not report the default branch.');
  if (base === info.branch) throw new AppError('VALIDATION', `You are on the default branch "${base}". Switch to a feature branch to open a pull request.`);
  const yes = await d.confirm(
    `Open ${a.draft ? 'a draft ' : 'a '}pull request on ${r.owner}/${r.repo}: "${info.branch}" into "${base}"?`,
    `Title: ${a.title}\n\nThis creates a pull request on GitHub under your account. Nothing is merged.`,
  );
  if (!yes) return { ok: true, cancelled: true, url: null };
  const created = rec(await call(d.fetch, token, `/repos/${r.owner}/${r.repo}/pulls`, 'opening the pull request', { method: 'POST', body: JSON.stringify({ title: a.title, head: info.branch, base, body: a.body ?? '', draft: a.draft }) }));
  const url = link(created.html_url);
  if (!url) throw new AppError('INTERNAL', 'GitHub returned an unexpected response when opening the pull request.');
  return { ok: true, cancelled: false, url };
}
