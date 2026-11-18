// G3: create a GitHub repo through the REST API (main only, injected fetch) and publish the current branch to it.
// The token comes from github.token() and goes only into the Authorization header here and the child env of git push.
import { AppError } from '../errors';
import type { Git } from '../git';
import type { Fetch } from './auth';

export const REPO_NAME = /^[A-Za-z0-9._-]{1,100}$/;

export interface PublishArgs {
  name: string;
  private: boolean;
  description?: string | undefined;
}

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});

/** Maps GitHub's create-repo failures to messages the user can act on. No retry: a repeat could create twice. */
export function createRepoError(status: number, body: Record<string, unknown>): AppError {
  const msg = typeof body.message === 'string' ? body.message : '';
  const errs = JSON.stringify(body.errors ?? '');
  if (status === 401) return new AppError('PERMISSION_DENIED', 'GitHub rejected the saved sign-in. Sign out and sign in again in Settings.');
  if (status === 403) return new AppError('PERMISSION_DENIED', `GitHub refused to create the repository (${msg || 'forbidden'}). If it belongs to an organization, that organization may require SSO authorization or restrict repo creation.`);
  if (status === 422 && /already exists/i.test(errs + msg)) return new AppError('VALIDATION', 'A repository with that name already exists on your account. Choose another name.');
  if (status === 422) return new AppError('VALIDATION', `GitHub rejected the repository details: ${msg || 'validation failed'}`);
  return new AppError('INTERNAL', `GitHub could not create the repository (HTTP ${status}${msg ? `: ${msg}` : ''}).`);
}

export async function createRepo(fetch: Fetch, token: string, a: PublishArgs): Promise<{ htmlUrl: string; cloneUrl: string; fullName: string }> {
  if (!REPO_NAME.test(a.name) || a.name === '.' || a.name === '..') throw new AppError('VALIDATION', 'Repository name may use letters, digits, ".", "-" and "_" only.');
  const res = await fetch('https://api.github.com/user/repos', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'Orbyte-IDE' },
    body: JSON.stringify({ name: a.name, private: a.private, description: a.description?.slice(0, 350) || undefined, auto_init: false }),
    signal: AbortSignal.timeout(20_000),
  });
  const body = rec(await res.json().catch(() => ({})));
  if (!res.ok) throw createRepoError(res.status, body);
  const htmlUrl = body.html_url;
  const cloneUrl = body.clone_url;
  const fullName = body.full_name;
  if (typeof htmlUrl !== 'string' || typeof cloneUrl !== 'string' || typeof fullName !== 'string' || !htmlUrl.startsWith('https://github.com/')) {
    throw new AppError('INTERNAL', 'GitHub returned an unexpected response when creating the repository.');
  }
  return { htmlUrl, cloneUrl, fullName };
}

export interface PublishCheck {
  login: string | null;
  defaultName: string;
  hasOrigin: boolean;
  hasCommits: boolean;
  warnings: { kind: string; path: string }[];
}

export interface PublishDeps {
  git: Git;
  fetch: Fetch;
  token: () => Promise<string>;
  confirm: (message: string, detail: string) => Promise<boolean>;
}

export async function publishCheck(git: Git, login: string | null, folderName: string): Promise<PublishCheck> {
  const [remotes, info, warnings] = await Promise.all([git.remotes(), git.info(), git.preflight()]);
  const defaultName = folderName.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 100) || 'project';
  return { login, defaultName, hasOrigin: remotes.some((r) => r.name === 'origin'), hasCommits: info.hasCommits, warnings };
}

export async function publish(d: PublishDeps, a: PublishArgs): Promise<{ ok: true; url: string; cancelled: false } | { ok: true; cancelled: true; url: null }> {
  const info = await d.git.info();
  if (!info.branch) throw new AppError('INTERNAL', 'Switch to a branch before publishing');
  if (!info.hasCommits) throw new AppError('INTERNAL', 'Commit something before publishing');
  if ((await d.git.remotes()).some((r) => r.name === 'origin')) throw new AppError('VALIDATION', 'This folder already has an "origin" remote; Orbyte will not replace it.');
  const token = await d.token();
  const yes = await d.confirm(
    `Create ${a.private ? 'private' : 'PUBLIC'} GitHub repository "${a.name}" and push "${info.branch}" to it?`,
    `This creates a new repository on your GitHub account, adds it as the "origin" remote, and pushes the current branch (not forced).${a.private ? '' : '\n\nA public repository is visible to everyone.'}`,
  );
  if (!yes) return { ok: true, cancelled: true, url: null };
  const repo = await createRepo(d.fetch, token, a);
  await d.git.addRemote('origin', repo.cloneUrl);
  try {
    await d.git.push(token);
  } catch (e) {
    const m = e instanceof Error ? e.message : 'push failed';
    throw new AppError('INTERNAL', `Created ${repo.fullName} and added it as origin, but the push failed: ${m}. Use Publish Branch again to retry.`);
  }
  return { ok: true, cancelled: false, url: repo.htmlUrl };
}
