# Proposal: GitHub version control for Orbyte (NOT APPROVED, nothing implemented)

Status: awaiting user approval. Per CLAUDE.md rule 15 this documents rationale before any architecture or dependency change. It adds **no npm dependencies** and does not edit the blueprint until approved.

Sources: VS Code docs (sourcecontrol/overview, staging-commits, repos-remotes, branches-worktrees, history, github, start of merge-conflicts; other sections only mapped, not read) and GitHub/Git/Electron docs (device flow, scopes, rate limits, gitcredentials, safeStorage). Items marked *unverified* must be tested before relying on them.

## 1. What Orbyte has today (verified in source)

| Area | Orbyte now |
|---|---|
| Git runner | `src/main/git.ts`: absolute git, argv only, `SAFE_CONFIG` (no fsmonitor/pager/external diff), commit with hooks disabled and `--no-verify`, 15 s timeout |
| Operations | status (porcelain v2), diff, stage, unstage, commit only (`git:*` channels) |
| UI | `ScmPanel.tsx` (126 lines) plus a branch chip in the title bar (read only) |
| Secrets | `secrets.ts` over `secret_refs` (safeStorage), main-only reveal, native confirm, Redactor |
| Worktrees | Mission Control (other session, do not touch) |
| Missing | discard, branches, remotes, push, pull, fetch, sync, log/graph, stash, blame, merge conflicts, GitHub account, create repo, clone, PRs, ahead/behind, https link opener (no `shell.openExternal`) |

## 2. VS Code vs Orbyte, and what to adopt

P0 = required for "sign in, create repo, push, update". P1 = should follow. P2 = later.

| # | VS Code feature | Orbyte | Decision |
|---|---|---|---|
| 1 | Changes / Staged lists, U/M/D badges, count badge | partial (lists exist) | P0 polish: badges, activity-bar count |
| 2 | Commit box + dropdown (Amend, Commit All, Undo Last Commit) | commit only | P0 Amend/Undo Last; P1 Commit All |
| 3 | Sync Changes with ↑N ↓M in status bar | none | P0 |
| 4 | Publish to GitHub (name, public/private, initial files) | none | P0 |
| 5 | Browser sign-in + manual token fallback | none | P0 (device flow, see 4) |
| 6 | Publish Branch / push sets upstream | none | P0 |
| 7 | Pull, Pull (Rebase), Fetch, Fetch All, Prune | none | P0 Fetch/Pull (ff-only); P1 rebase/prune |
| 8 | Branch picker (local/remote/recent, create from) | read-only chip | P0 switch/create; P1 rename/delete |
| 9 | Discard with confirm (untracked to Trash) | none | P0, always native confirm |
| 10 | Diff inline / side by side | Monaco diff exists in app | P1 reuse |
| 11 | Line/selection staging | none | P2 |
| 12 | Gutter change decorations | none | P1 |
| 13 | Graph with incoming/outgoing, commit details | none | P1 |
| 14 | Timeline per file, compare | none | P2 |
| 15 | Blame | none | P2 |
| 16 | AI commit message (sparkle) | none | P1: use selected provider, text only, user reviews |
| 17 | Stash set | none | P1 |
| 18 | Merge conflicts: accept current/incoming/both, 3-way editor | none | P1 detect + accept actions; P2 3-way |
| 19 | Clone from GitHub (repo list) | none | P1 |
| 20 | Auto-fetch (180 s default, no auto pull/push) | none | P1, off by default |
| 21 | Create PR (base/branch, template, draft), review mode, queries, issue to branch | none | P2 (separate gate) |
| 22 | Credential helper | n/a | replaced by our own token path |
| 23 | Workspace Trust after clone | none | P1 prompt after clone |
| 24 | Repositories view multi-repo | single workspace | P2 |
| 25 | Git worktrees UI | Mission Control | leave to Phase 9 session |
| 26 | Commit message history up/down, long-message editor | none | P1 |
| 27 | Cherry-pick, detached checkout | none | P2 |

Not adopted: GitHub Repositories virtual workspace, Copilot-specific features, Co-authored-by AI trailer setting (we may add a trailer later, opt in).

## 3. Design decisions with rationale

1. **Auth = classic GitHub OAuth App, Device Flow, client ID only, no secret shipped.** Desktop apps cannot keep a secret; device flow is the only secret-free path verified. GitHub says device flow is phishing-prone, so we show the code in-app, open only `https://github.com/login/device`, and tell the user to check the page is github.com. Alternative rejected: a GitHub App (cannot confirm it can call `POST /user/repos`, per-repo install friction). Alternative rejected: loopback + PKCE (client secret requirement at token exchange *unverified*; custom-protocol handlers are fragile on Windows).
2. **Scopes:** `repo read:user` (`public_repo` if user chooses public-only), `workflow` only on demand when a push touches `.github/workflows`. Skip `user:email`. After sign-in, compare granted `scope` to requested.
3. **Token storage:** only through `secrets.ts` (`secret_refs`, safeStorage/DPAPI). Never to the renderer; renderer gets `{login, avatarUrl, scopes}`. If encryption is unavailable, hold in memory for the session only and say so. Register the token and `gho_/ghu_/ghp_/ghs_/ghr_/github_pat_` prefixes with the Redactor. DPAPI does not protect against other apps in the same Windows session (residual risk, stated in UI).
4. **Push credential path:** spawn git with `GIT_TERMINAL_PROMPT=0`, `-c credential.helper=` to reset, then a one-shot `credential.https://github.com.helper` that prints `username=x-access-token` and `password` read from a child env var; `credential.useHttpPath=true`. Never put the token in a URL, argv, `.git/config`, Git Credential Manager, or terminal/agent env. Only for `https://github.com/` remotes; SSH and other hosts are not touched (we explain, and offer to switch remote to HTTPS after confirm). Hooks stay disabled for push (`core.hooksPath` to the empty dir), so repo hooks never run with a token present.
5. **Renderer CSP stays `connect-src 'self'`.** All GitHub REST goes through main with an injectable `fetch` (testable). New validated opener: `shell.openExternal` allowed for exactly `https://github.com/login/device` and the repo URL after creation, nothing else.
6. **Approvals (rule 9, 14):** separate native confirms for (a) sign in/out, (b) create repo (name, visibility, owner), (c) add remote, (d) each push/force never offered. Diff approval never authorizes network. No force push. Discard and delete branch always confirm.
7. **Publish flow (matches VS Code):** requires a repo and ≥1 commit (else offer to init/commit); warn on tracked `node_modules`, `.env`, `*.key`, files over 100 MB; `auto_init=false`; branch name from `git symbolic-ref --short HEAD` (not assumed `main`); existing `origin` is shown, never overwritten; then `push -u origin <branch>`. Name collision (HTTP 422) shown as "name taken". 403 shown as org policy/SSO hint; 401 triggers re-login. No blind retries on repo creation (secondary rate limit).
8. **Sync:** fetch, then `pull --ff-only`, then push; on divergence stop and show "needs merge/rebase", never auto-resolve. Mirrors VS Code (pull conflict blocks push).
9. **Performance (R24):** no polling by default; status refreshes on watcher events already present; ahead/behind computed from last fetch with `rev-list --left-right --count`; optional auto-fetch ≥ 180 s, off by default; log paged (100).
10. **AI commit message:** uses the user's chosen provider with the staged diff (size capped, secrets redacted), result placed in the box for editing, never auto-committed.

## 4. File-level plan

Main (new): `src/main/github/auth.ts` (device flow state machine, polling with `interval`/`slow_down`/`expired_token`), `src/main/github/api.ts` (`getUser`, `createRepo`, `listRepos`, error mapping), `src/main/github/credential.ts` (env-only credential helper builder), `src/main/github/preflight.ts` (large file / secret-like file scan).
Main (extend): `git.ts` adds `discard, restoreUntracked, branches, checkout, createBranch, remotes, addRemote, fetch, pull, push, log, aheadBehind, amend, undoLastCommit, stash*` (all argv, safe config). `index.ts` wiring, `redact.ts` patterns, a validated `openExternal` helper.
Shared: Zod schemas in `src/shared/schemas/git.ts` and `github.ts`; channels `git:*` extended and `github:signIn|cancelSignIn|status|signOut|createRepo|listRepos`; `api.ts` types; preload bridge key `github`; `contract.ts` entries (also update `shell.spec.ts` bridge-key list).
Renderer: rework `ScmPanel.tsx` (sections: sign-in card, Changes, Staged, commit box + dropdown, Sync/Publish button, branch picker, history list); status-bar sync indicator next to `BranchChip`; "Publish to GitHub" dialog; device-code modal with copy button and countdown; Settings > Accounts entry. Liquid glass styling per R8.

Do not touch: `tasks.ts`, `patch/engine.ts`, Mission Control/worktree files (R39, R43).

## 5. Phases and gates (stop and report at each)

- **G1 Local git completeness:** discard, amend, undo last commit, branches, fetch/pull/push for non-auth remotes, ahead/behind, sync button. Gate: unit tests with a throwaway temp repo and a local bare remote; no network.
- **G2 GitHub sign-in:** device flow, secret storage, redaction, opener, sign-out. Gate: unit tests with a faked fetch (pending, slow_down, expired, denied, scope reduced); one manual real sign-in by the user.
- **G3 Publish and push:** create repo, add remote, push -u, credential helper, preflight. Gate: tests for argv/env containing no token (`ps`/trace check), faked REST; manual real publish to a throwaway private repo, which you must approve at that time.
- **G4 History, stash, conflicts, AI commit message, clone, auto-fetch.**
- **G5 (optional) PRs/issues.**
Each gate: changed files, exact commands, results, unverified items, residual risks. Typecheck, full vitest, Playwright run before each stop.

## 6. Risks
High: token leakage (argv/URL/config/GCM/logs/child env) mitigated in 3.3-3.4. High: same-session apps can read DPAPI blobs (accepted, disclosed). Medium: `repo` scope is broad; device-flow phishing; org SSO blocks; rate limits. Unverified: VS Code's exact publish prompts, OAuth App can do everything above with device flow only (test at G2), `DELETE` token revoke needs the client secret (sign-out only deletes locally and links to GitHub Settings > Applications).

## 7. Decisions needed from you
1. Register the OAuth App yourself (Settings > Developer settings > OAuth Apps, tick "Enable Device Flow", no secret) and give me only the **client ID**? Or should Orbyte ship a client ID I add later as a placeholder?
2. Default repo visibility: private (recommended)?
3. Scope of first release: G1 to G3 now, G4/G5 later (recommended)?
4. Allow the optional AI commit message in G4?
