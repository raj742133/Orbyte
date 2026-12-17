import { z } from 'zod';

// G2: the renderer sees only this state. The token, device code and client secret never cross IPC.
export const GithubState = z
  .object({
    configured: z.boolean(),
    phase: z.enum(['idle', 'pending', 'signedIn']),
    login: z.string().nullable(),
    userCode: z.string().nullable(),
    verificationUri: z.string().nullable(),
    error: z.string().nullable(),
  })
  .strict();
export type GithubState = z.infer<typeof GithubState>;

export const GithubPublishCheck = z
  .object({
    login: z.string().nullable(),
    defaultName: z.string(),
    hasOrigin: z.boolean(),
    hasCommits: z.boolean(),
    warnings: z.array(z.object({ kind: z.string(), path: z.string() }).strict()),
  })
  .strict();
export const GithubPublishRequest = z
  .object({
    name: z.string().regex(/^[A-Za-z0-9._-]{1,100}$/),
    private: z.boolean(),
    description: z.string().max(350).optional(),
  })
  .strict();
export const GithubPublishResult = z.object({ ok: z.literal(true), cancelled: z.boolean(), url: z.string().nullable() }).strict();
export const GithubCloneRequest = z.object({ url: z.string().min(1).max(300) }).strict();
export const GithubCloneResult = z.object({ ok: z.literal(true), cancelled: z.boolean(), path: z.string().nullable() }).strict();
export const GithubPull = z.object({ number: z.number().int(), title: z.string(), author: z.string(), draft: z.boolean(), head: z.string(), base: z.string(), checks: z.enum(['passed', 'failed', 'pending']).optional(), url: z.string() }).strict();
export const GithubIssue = z.object({ number: z.number().int(), title: z.string(), author: z.string(), labels: z.array(z.string()), url: z.string() }).strict();
export const GithubPulls = z.object({ items: z.array(GithubPull), more: z.boolean() }).strict();
export const GithubIssues = z.object({ items: z.array(GithubIssue), more: z.boolean() }).strict();
export const GithubListRequest = z.object({ page: z.number().int().min(1).max(50).optional() }).strict();
// Only a pull request or issue page on github.com is ever opened in the browser.
export const GITHUB_ITEM_URL = /^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/(pull|issues)\/\d+$/;
export const GithubRepo = z.object({ fullName: z.string(), url: z.string(), isPrivate: z.boolean(), description: z.string() }).strict();
export const GithubRepos = z.object({ items: z.array(GithubRepo) }).strict();
export const GithubOpenUrlRequest = z.object({ url: z.string().max(300).regex(GITHUB_ITEM_URL) }).strict();
export const GithubOpenUrlResult = z.object({ ok: z.literal(true) }).strict();
export const GithubCreatePullRequest = z.object({ title: z.string().trim().min(1).max(256), body: z.string().max(20000).optional(), draft: z.boolean() }).strict();
export type GithubRepos = z.infer<typeof GithubRepos>;
export type GithubPulls = z.infer<typeof GithubPulls>;
export type GithubIssues = z.infer<typeof GithubIssues>;
export type GithubCloneResult = z.infer<typeof GithubCloneResult>;
export type GithubPublishCheck = z.infer<typeof GithubPublishCheck>;
export type GithubPublishResult = z.infer<typeof GithubPublishResult>;
