# Decisions log

Each entry records what changed, why, and its impact. The blueprint is the spec; this file records deviations and choices it leaves open.

## Phase 1 (2026-11-06)

### Dependencies
| Package | Version | Why | Impact |
|---|---|---|---|
| electron | 45.1.0 | Runtime per blueprint | Its binary download needs a postinstall. npm 11.16 blocks install scripts by default, so `"allowScripts": {"electron@45.1.0": true}` allows only that one package. A fresh clone may still need `node node_modules/electron/install.js` if scripts were skipped |
| react, react-dom | 19.3.1 | Renderer UI per blueprint | — |
| zod | 4.6.7 | IPC and argument validation (CLAUDE.md rule 6) | All IPC payloads are parsed in main before use |
| zustand | 5.0.16 | Small renderer store, no providers | Store created per window with the API injected, so tests can pass a fake API |
| electron-vite, vite, @vitejs/plugin-react | 6.0.0 / 8.3.5 / 6.1.2 | Single build for main, preload and renderer | — |
| vitest, jsdom, @testing-library/react, @testing-library/dom | 5.0.5 / 30.1.3 / 16.3.3 / 10.4.2 | Unit, integration, security and renderer tests | `@testing-library/jest-dom` is not used: plain `expect` assertions cover what we need, saving one dependency and its global matcher setup |
| @playwright/test | 1.64.1 | E2E against the built app via `_electron` | No browser downloads needed; it drives the Electron binary |
| typescript | 7.0.2 | Type checking | Three projects: node (main, preload, shared, tests), web (renderer), e2e (Node plus the DOM, because `page.evaluate` bodies run in the page) |

Persistence uses `node:sqlite` (built into Electron 45's Node), not better-sqlite3, so there is no native module to rebuild.

### Build and runtime
- **Preload is built as CommonJS (`out/preload/index.cjs`), and `"type": "module"` was removed from package.json.** A sandboxed preload can't load ESM. Impact: the config files are ESM-in-CJS, and Vite prints a harmless `configLoader: 'native'` warning.
- **The production renderer is served from the `app://orbyte` custom protocol, with CSP sent as a response header.** It isn't loaded from `file://` or a meta tag, so a header CSP can't be removed by page content and path traversal is checked in one handler. E2E #5 verifies this: inline script is blocked and `fetch` to the network is blocked.
- **`ORBYTE_USER_DATA_DIR` overrides `app.getPath('userData')` (`src/main/index.ts:21`).** E2E needs an isolated profile per test. It is ignored when `app.isPackaged`, so it only works for `electron .` runs.
- **`startupMs` falls back to the time of the first `app:getInfo`.** The renderer asks for it before `ready-to-show` fires, so the real app never showed "Started in N ms". Found by ponytail-review; E2E #1 now asserts it.
- **The renderer store has a `loaded` flag.** A failed or rejected `getInfo` shows "Unknown version" instead of "Loading…" forever.
- **The secret redactor keeps registered secret values in main-process memory** so it can scrub them from logs and errors. Values are registered on store, on reveal, and at startup (`secrets.registerAll()` decrypts each stored secret once), so secrets from earlier runs are redacted from the first output. SECURITY.md P2-7 used to say "stored as hashes" and has been updated to match the code. Hashing would cost a hash per window of every logged string, for no gain against a same-user memory reader (A4), who can already read the decrypted value.

### UI
- **Icons:** better-icons (installed globally, Iconify API approved by the user) was used to pick Lucide icons. The SVG paths are inlined in `src/renderer/src/icons.tsx`, so there is no icon font, CDN or runtime fetch, and the CSP stays `img-src 'self'`.
- **Focus colour:** the focus ring got its own token, with ≥3:1 contrast against both themes, instead of reusing the accent. Some accents, such as amber on light, fell below 3:1.
- **Radio z-index:** `.option input` gets `z-index: 1`. The visible `<span>` was painting over the transparent radio, so clicks and the `:hover` state hit the span. Keyboard use was unaffected.
- **break-ui layout fixes**, found with the worst-case fixtures in `tests/e2e/worst-case.spec.ts`:
  - **Status bar:** wraps instead of squeezing. The safe-mode reason ellipsizes with a `title` and keeps at least 12ch. The version and startup time never shrink.
  - **Missing data:** an empty version shows "Unknown version", and a safe-mode reason that is empty or null shows "unknown cause".
  - **Settings panel:** its width and height are capped to the viewport, and it scrolls internally.
  - **Errors:** error text wraps long paths (`overflow-wrap: anywhere`). An empty IPC error message falls back to "Settings could not be saved."
  - **Narrow windows:** at ≤600px CSS width (200% zoom of the 720×480 minimum window), the workbench becomes a single scrolling column.
- **Renderer bundle:** 745 kB in Phase 1 (single chunk). Split by `React.lazy` in Phase 2 (see below). Budget is set in Phase 10.

## Phase 2 (2026-11-06)

### Dependencies
| Package | Version | Why | Impact |
|---|---|---|---|
| monaco-editor | 0.57.0 | Editor per blueprint | Large (see bundle below). Loaded through a trimmed entry |
| @xterm/xterm, @xterm/addon-fit | 6.0.0 / 0.11.0 | Terminal renderer | — |
| node-pty | 1.1.0 | ConPTY terminal (D2) | Its N-API prebuilds load in Electron 45 without a rebuild. Its install script is **not** allowlisted and never runs; `electron-rebuild` must not be run on it (winpty build fails) |
| dompurify (override) | 3.4.17 | Monaco 0.57.0 pulls in dompurify ≤3.4.16, which has critical DOM-XSS advisories (e.g. GHSA-p98j-92pf-mc4p). npm's only offered fix was downgrading Monaco | `overrides` forces the patched version. Drop it when Monaco ships with ≥3.4.17 |

### Security baseline changes
- **CSP `style-src 'self' 'unsafe-inline'`.** Monaco injects `<style>` elements and has no nonce hook. Scripts stay `script-src 'self'`; a unit test asserts `style-src` is the only directive with `unsafe-inline`. Alternative considered: a nonce via a patched Monaco. Rejected as an ongoing patch burden. Impact: injected CSS (not script) could restyle the UI. Disclosed in SECURITY §7.
- **`worker-src 'self'` (no `blob:`).** The Vite `?worker` build emits a same-origin worker file. E2E (`workspace.spec.ts`) asserts the Monaco worker starts and the console shows no CSP or worker errors; a unit test asserts the CSP has no `blob:` or `*`.
- **Path policy (`src/main/fs-policy.ts`).** Every renderer path is relative to the opened root, resolved lexically, then canonicalised with `fs.realpath.native` (fs/promises has no `.native`). The native variant expands junctions, symlinks and 8.3 short names; any mismatch with the lexical path is refused (SECURITY P2-2). Writes are capped by the 1 MB IPC payload limit; reads at 5 MB.
- **Saves are compare-and-swap.** `workspace.write` takes the hash the renderer last read; a different on-disk hash returns `CONFLICT` and nothing is written.
- **Git runs with forced safe config** (`core.fsmonitor=false`, `diff.external=`, `core.pager=cat`, `color.ui=false`, `core.quotepath=off`), by absolute path, no shell. Diff output is capped at 2 MB.
- **Terminal process cleanup.** Kill snapshots the process tree, then `taskkill /T /F` by absolute System32 path, and reports any survivors to the renderer. App quit kills every PTY. Windows Job Objects were not used: node-pty doesn't expose one and adding native code was out of scope.

### Renderer
- **Events bridge.** `window.orbyte.events.on(name, cb)` carries main→renderer pushes (`terminal:data`, `terminal:exit`) only; it returns an unsubscribe. `OrbyteBridge` = request API + events.
- **Trimmed Monaco entry (`src/renderer/src/monaco.ts`).** Imports the editor contribs, Monarch tokenizers and the base editor worker only; the TS/CSS/HTML/JSON language services and LSP client are left out. Generated from Monaco's own `editor.main.js` by a one-off script; regenerate on a Monaco upgrade.
- **Editor and terminal panes load with `React.lazy`.** Bundle after `npm run build`: shell `index` ≈756 kB, `EditorPane` ≈7.19 MB, `TerminalPane` ≈418 kB, plus the editor worker and codicon font. Not budgeted yet (Phase 10).

### Review fixes (Phase 1 gaps + Phase 2 residuals, 2026-11-06)
- **Secret save/delete needs user approval.** `createSecretsService` takes a `confirm` callback; main shows a native `dialog.showMessageBox` (default = Cancel). Declined → `PERMISSION_DENIED`. A missing id returns `deleted: false` without asking. E2E stubs the dialog through `app.evaluate`; there is no production bypass. Rationale: the renderer is untrusted (rule 7), so it may ask but not decide.
- **Startup redaction.** `registerAll()` runs at startup, fire-and-forget; failures are logged, not fatal.
- **`PRAGMA secure_delete = ON` + `wal_checkpoint(TRUNCATE)` after delete.** Integration test: the deleted ciphertext appears in no file. Backups made before migrations still keep old ciphertext (disclosed, SECURITY §7.11).
- **Read-only health check.** An existing DB is opened read-only for `quick_check` first, so a damaged file is never written (no WAL recovery, no journal). Read-write open re-checks only if the read-only open failed. Test: file bytes unchanged, no `-wal`/`-journal`.
- **`.git` writes refused** in `fs-policy.ts`; reads allowed.
- **PTY redaction hold-back** (`HOLD_MS = 30`) joins secrets split across chunks.
- **Kill re-sweep** (`SWEEP_ROUNDS = 3`) by stale ParentProcessId catches detached children.
- **New tests:** Windows 8.3 short-name refusal (ran, not skipped); e2e #10 focus ring (computed outline ≥1px — 2px snaps to 1.6px at 125% scaling); e2e #11 a second window with the same origin and preload gets `FORBIDDEN_ORIGIN` at runtime.
- **Still deferred:** node-pty in a packaged build, fuses and installer (Phase 10); Linux safeStorage (no Linux machine). Still disclosed: dev CSP inline script (now loopback-only), bundle size, inline styles (re-tested; Monaco needs them). Risk-review pass: ACL preserved on save, registered-secret hold across gaps, backups scrubbed on secret delete, Kill race test.

## Phase 3: providers, router, Gradio connector (2026-11-08)

### Dependency
| Package | Version | Why | Impact |
|---|---|---|---|
| @gradio/client | 2.7.2 (exact) | Official client; handles the Gradio queue/SSE protocol, which we should not reimplement | Pulls in `fetch-event-stream` ^0.1.5. Node >=18. Loaded by dynamic import from the main process only |

### Decisions
- **Library only, no live wiring.** No tokens or live Space calls were approved for this phase. The connector is tested against a fake client; `connectGradio` (the real client wrapper) is not exercised. There is deliberately no IPC channel that touches the network.
- **Nothing assumed.** Endpoints come from `view_api()`; `/predict`, streaming, tool calling and cancellation are never presumed. Every capability is stored `unknown` and changes only with recorded evidence. `unknown` never satisfies a router requirement.
- **Router is pure and conservative.** One pattern match classifies a task, otherwise `general`. Privacy and billing ceilings also bind a manual provider choice. `routedBy: 'orbyte'` separates Orbyte routing from a Space's internal routing.
- **Retries.** Only queue-full, cold-start and pre-start transport failures are retried: bounded attempts, full jitter, one shared time budget. Quota and auth stop at once.
- **Registry migration v2** adds a `providers` table. Corrupt capabilities JSON reads back as `unknown`.

### Unverified (recorded as unknown, not assumed)
- Whether Gradio cancels a *started* job server-side (`cancel()` is documented only for queued jobs).
- The ZeroGPU quota-exhaustion error shape. `classifyGradioFailure` matches on message text and is a heuristic.
- How a client-passed token is attributed to ZeroGPU quota.
- Whether the client throws or yields a status event for each failure kind.

## Phase 4: single-agent runtime, approvals, patch engine, Flight Recorder (offline gate)

### Decisions
- **Approval-first only.** `prepare` stages a patch in memory with the base hash; nothing touches disk until the user approves. Apply goes through `Workspace.write` with the expected hash, so a stale file fails with `CONFLICT` instead of being overwritten.
- **Model output is untrusted.** Each turn is parsed with a strict Zod `ModelTurn`; any extra key (for example `exec`) fails the task. The runtime has no command, network or credential tools. Steps are bounded (`maxSteps`, default 8).
- **Flight Recorder, migration v3.** `tasks`, append-only `events` (SQLite triggers refuse UPDATE/DELETE) and `patch_artifacts`. Payloads are redacted (secret-named keys, then registered values) and capped at 64 KB before they are written. Events carry `schemaVersion: 1`.
- **Recovery never resumes.** On startup, open tasks become `failed` (`task.interrupted`) and pending/approved patches become `expired`. Skipped in safe mode.
- **IPC.** `tasks:list|events|export` and `approvals:pending` are reads; `approvals:decide` is a write, so safe mode blocks it.

- **Manual task delete, migration v4.** `tasks:delete` (write; blocked in safe mode) removes a finished task with its events and patches in one transaction. The `events_no_delete` trigger now allows a delete only for a task id listed in `purge_gate`, which the recorder fills and empties inside that transaction. Open tasks must be cancelled first. Nothing auto-deletes.
- **Assistant panel.** Lists pending patches with their diff and Approve/Reject, task history with status, events and patch states, and a two-click Delete for finished tasks. All model and workspace text is rendered as plain text; it polls every 2 s.
- **Expiry kept.** Staged patches stay in memory and expire on restart; restoring them would put unapproved content on disk. The panel explains an expired patch.

### Deferred
- No `agent:start` channel and no real model client: live provider calls are not approved. The runtime is exercised with a scripted model in tests only.

## Phase 4 provider slice: Antigravity CLI adapter (offline gate)

### Decisions
- **Uses the `agy` CLI headless (`-p --output-format stream-json`), not ACP.** The headless flags are documented in detail. The ACP (`agy acp`) method shapes could not be checked without the CLI. ACP can come later behind the same `ModelClient`.
- **Three auth modes.** In `login` mode the CLI uses its own signed-in session and Google plan quota. `api-key` passes a stored Gemini key in the child env (`GEMINI_API_KEY`) only. `adc` sets `AGY_ADC_AUTH=true`. Ambient `GEMINI_API_KEY`, `GOOGLE_API_KEY` and `AGY_ADC_AUTH` are always removed first, along with `ELECTRON_*`, `ORBYTE_*`, `VITE_*` and `NODE_OPTIONS`.
- **Login mode needs a stored acknowledgement.** Google's Antigravity terms and FAQ say that wrapping `agy` in third-party apps is not supported on consumer plans and may lead to suspension. The target schema refuses `mode: "login"` unless `loginTermsAcknowledged: true`, and the provider's quota notice repeats the warning. The user chose this mode knowing the risk; Google does not endorse it.
- **Orbyte never touches the CLI's credentials or config.** It does not read the keyring, copy tokens, or edit `~/.gemini/antigravity-cli/settings.json`. API-key mode needs the user to set `"modelProvider":"gemini"` there themselves.
- **The CLI's own tools stay off.** No `--mode`, `--sandbox` or `--dangerously-skip-permissions`; the docs say headless tool approvals are soft-denied. The prompt asks for one JSON `ModelTurn`, so file changes still go through `PatchEngine` and the approval broker.
- **No executable path over IPC.** The target holds `command: "agy"` only. The main process resolves it on PATH (absolute dirs only) and spawns with `shell:false`. `model` cannot start with `-`.
- **`spawnStream` helper** (`process.ts`): line-streamed stdout, 10 MB cap (stops reading and kills the tree), 4 KB stderr tail, timeout and AbortSignal kill via `killTree`. Prompts over 24k chars are refused (`TOO_LARGE`) to stay under the Windows command-line limit.
- **Continuity.** The `conversation_id` from the stream is kept per task and passed back with `--conversation`; follow-up turns send only new history.
- **No migration.** `agent-cli` is a new `kind` value; the target is stored as normalised JSON.

### Unverified (the CLI was never installed or run)
- Every `agy` flag, event field (`conversation_id`, `status`, `response`, `error`) and status string is taken from the docs.
- Whether Pro quota applies to `agy -p` in login mode, and what a quota-exhausted error looks like.
- What killing the process does to a stored conversation.

### Deferred
- ~~Running it from the app~~: done in the wiring slice below.

## Phase 4 wiring: run Antigravity CLI tasks from the Assistant panel (offline gate)

### Decisions
- **`tasks:run` takes only `{providerId, prompt}`** (uuid, 1-8000 chars, strict). The command, auth mode and key stay in the stored provider in main. It is a `write` channel, so safe mode blocks it. `tasks:cancel` is `read` so a stop always works.
- **One run at a time** (`BUSY`). Approvals and the CLI conversation are per run, and the target machine has 8 GB of RAM.
- **The client is built before the task record.** A missing workspace, a disabled provider, a non-`agent-cli` kind or an invalid stored target fails with no task created.
- **Tasks are keyed by a hash of the workspace root** (sha256, 16 hex), so the recorder never stores the local path.
- **`provider.run` event** per CLI call: mode, model, status, duration, stream-event count, conversation id. A recorder failure there cannot break the run.
- **Quit waits for runs.** `before-quit` aborts every run and waits for the CLI trees to be killed, alongside terminals.
- **UI:** the Assistant panel shows a Connect form when no enabled `agent-cli` provider exists. The form offers login or ADC mode and an optional model, and login mode needs the terms checkbox before Connect is enabled. When a provider exists, the panel shows a provider select, its quota notice, a prompt box and Run, or Cancel while a task is open. API-key mode is not in this form, because it needs the secrets flow first. All output is shown as text.
- **E2E #1 locator scoped** to the footer status bar. The terminal panel also has a `role=status` element, so the unscoped locator was ambiguous once the layout showed it.

### Unverified
- The real `agy` has still never run. Everything above was tested against a fake CLI.
- The run, cancel and approve flow was not exercised by hand in the app with real data.
- The new form was not checked in dark mode or at 200% zoom by hand; the worst-case E2E covers the empty state at 1x and 2x zoom.
- Residual risk: in api-key mode the key stays in memory, in a closure, for the task's lifetime.

## Liquid-glass layer (glass.css), no new dependency
- Added `src/renderer/styles/glass.css` (loaded after app.css): blur + translucent fill + edge + highlight on panels, bars, cards, composer, settings. Honors prefers-reduced-transparency and forced-colors. `.rail` has no backdrop-filter because it would become the containing block of the fixed Settings popover.
- liquidglassdesign.com hosts no code (gallery only; its terms bar reuse of gallery images), so only the documented CSS technique is used. liquid-glass-react / SVG displacement not adopted (partial Safari/Firefox support, unverified license, extra dependency).
- Astryx (meta/astryx, MIT, React 19 + StyleX, beta, 150+ components) NOT adopted yet: it needs the StyleX build plugin in the Vite config, theme packages and replacing Orbyte's own components; the README ships no glass styling and does not mention Electron. Pending a decision.

## Astryx adopted (Button), 2026-11-10
- Added `@astryxdesign/core`, `@astryxdesign/theme-neutral`, `@stylexjs/stylex` (MIT, Meta). Prebuilt CSS, no build plugin; the app is wrapped in `Theme` (neutral) and its CSS layers load before `tokens.css`/`app.css`/`glass.css`, so Orbyte's unlayered styles win.
- Impact: renderer only; no Node access or IPC change. Bundle grows (see build output). CSP unchanged (no inline-style failures seen in E2E).
- Scope so far: Button for Connect/Cancel, Approve/Reject and Open folder. Other controls stay native until each is checked against the E2E suite.
- Astryx Button renders hidden `role="status"` live regions, so the E2E safe-mode check now scopes its status query to the status bar.

## 2026-11-16 — tsx 4.20.6 added as a pinned devDependency
Rationale: `npm run test:real` ran `npx tsx ...`, which downloads an unpinned package at run time. Pinning it makes the manual real-CLI scripts reproducible and avoids an unreviewed install on each run. Impact: devDependency only (not shipped); esbuild's postinstall stays unapproved under npm 11 and tsx works without it. No runtime or security surface change.

## Phase 9 — Mission Control (2026-11-18), no new dependency (entry added 2026-12-02 from commits 4bd8c4d, 0b2bde3, ed19674, f73da21, 905caa9)
- **Isolation.** Each mission step runs one worker at a time in its own git worktree (a worktree is change isolation, not a sandbox: rule 8). A DAG scheduler orders steps; the service never exposes absolute worktree paths in status.
- **IPC.** `missions:check/start/status/cancel/list/review/apply/discard` and the worktree channels use names, not paths, and Zod validation. Start, apply, discard, worktree removal and branch deletion each need a native confirmation (removal and branch deletion are two-step). Starting is blocked in safe mode; cancelling is not.
- **Refusals.** The worktree manager refuses locked, running or foreign worktrees and branches it did not name. Worker changes are merged into the checkout uncommitted, only after the user reviews them.
- **Recovery.** Persisted missions are recovered at startup; missions are cancelled on project close and app quit. Running steps expose a task id that is not persisted.
- **Memory.** OUC-5: approved project memory is pinned once per mission so all workers see the same text.
- **Tests.** Real-git unit tests (service, merge/recovery, two-worker pilot with isolation, crash and conflict) and `tests/e2e/mission-panel.spec.ts`. Real Claude runs exist only as manual scripts (`tests/e2e/real-mission*.manual.ts`).
- **Not verified.** Two-worker behaviour with real providers beyond those manual runs; the occasional `mission-runner` failure under load (F403) has not been reproduced in 9 runs on 2026-12-02.

## Phase 10 — performance budgets, NSIS target, soak (2026-11-16), no new dependency
- `package.json`: `build.win.target` is now `nsis` (unsigned; per-user, not one-click, install dir selectable); `npm run dist` builds it (`pack` still produces the `--dir` build). `release/Orbyte Setup 0.1.0.exe` is 155 MB. SmartScreen will warn because it is unsigned. electron-builder fetched its NSIS and 7zip tools into its cache over the network.
- `scripts/soak.cjs <Orbyte.exe> [minutes]` launches a build with a throwaway `--user-data-dir`, stubs the native folder picker from the test side (packaged builds ignore `ORBYTE_*` test env vars on purpose, and no backdoor was added), runs a terminal smoke, cycles terminals and page reloads, and samples the process tree via `app.getAppMetrics()`.
- Smoke target: the NSIS installer was extracted with 7za into a temp folder (not installed on the system), and its `Orbyte.exe` was run.

### Measured (i5-11260H, 7.7 GB RAM, Windows 11, one machine, noisy)
| Metric | Measured | Budget |
|---|---|---|
| Packaged startup to `.workbench` | 580 ms and 1595 ms (two runs); dev build 728 ms, first contentful paint 708 ms | ≤ 3 s |
| Idle CPU, whole process tree (4 processes) | 0.25–0.6% typical, max 1.48% | ≤ 2% |
| Working set, whole tree | 92–251 MB over the soak; 468–474 MB in the 1-minute smoke run | ≤ 600 MB |
| 30-minute soak (45 terminal create/kill cycles, reload every 15) | no crash, no hang | no crash |
| 60-minute soak, heap-tracking (107 cycles) | no crash; working set 327 → 164 MB (first vs last fifth), peak 475 MB, max CPU 0.51%; main JS heap 10 → 12 MB, renderer JS heap 26 → 28 MB | no crash |

### Not established
- Memory growth (30-min run): average of first fifth of samples 92 MB, last fifth 172 MB, peak 251 MB. Samples swing by ±60 MB between readings, so this neither shows nor rules out a slow leak. The 60-minute run above (one machine, one run) shows flat JS heaps and a falling working set, so it found no leak trend; it is not a proof, and no heap snapshot or forced GC was taken.
- The 92 MB soak figures and the 470 MB smoke figures were both read from `getAppMetrics` and differ a lot; I did not find out why.
- No pre-change baseline exists, so the cost of recent components is unknown. The installer was not run through a real install/uninstall.

## 2026-11-17 — Universal Context (OUC) accepted; OUC-0 gates closed, OUC-1 started
Rationale and full design: `docs/universal-context/` (01 inspection, 02 ADRs, 03 spec, 04 roadmap, 05 tests, 06 questions, 07 self-review). The user answered Q1–Q11 with the recommendations and said "start implementation" (2026-11-17).
- Scope now: OUC-1 only (canonical store in `.orbyte/context/`, approval panel, injection into Orbyte-launched runs, recorder-derived handoff). No `AGENTS.md`/`CLAUDE.md` writes, no hooks, no extra model calls, no new dependency.
- U6 resolved from source: `AgentEvent.taskId` is mandatory and a foreign key to `tasks`, so panel edits that belong to no task are stored in the context tables (migration v6), not in the recorder.
- Naming: `ProjectContext` in `src/main/project-context.ts` already means "one open project's runtime"; OUC code lives in `src/main/context/` and uses "project memory" in the UI to avoid confusion.
- Impact: new IPC channels (Zod-validated, write channels safe-mode gated), additive migration v6, one injection seam in `tasks.ts`. Probes for U1/U2 (Q9) are deferred to OUC-2 entry and will be re-confirmed with exact commands first.

## OUC-1: EVENT_SCHEMA_VERSION not bumped
`context.supplied` and `context.external-change` are additive event types with their own payloads; existing readers ignore unknown types, so the version stays unchanged. Migration v6 adds only the `context_*` tables.

## 2026-11-17 — Preview: attach to any loopback server, full-screen, live Chrome view (user: "all three"), no new dependency
Rationale: the preview only opened the dev server Orbyte itself started, so a server started in another IDE could not be viewed, and the headless Chrome tool only returned page text to the agent, with no rendering or interaction for the user. R29 ("no other sites") is relaxed in two bounded ways, both approved in chat on 2026-11-17.
1. **Attach to a loopback origin** (`preview:open`). Only `localhost`, `127.0.0.1`, `[::1]` on any port; no credentials in the URL; http(s) only. The main process shows a native confirmation once per origin per session (a compromised renderer cannot click it). The same sandboxed preview window, request filter and per-origin lock apply. Port ownership is NOT verified (Orbyte did not start the server), and the panel says so.
2. **Full-screen** (`preview:fullscreen`) toggles the preview window; Esc or F11 leaves it. No security surface.
3. **Live Chrome view** (`src/main/live-chrome.ts`, `chrome:*` channels). One headless system Chrome with a throw-away profile (same flags and environment allow-list as `external-browser.ts`), driven over its loopback DevTools port with Node's built-in WebSocket. The active tab streams JPEG frames (`Page.startScreencast`) to the renderer as `chrome:frame` events; click, wheel and key input go back through Zod-validated `chrome:input`. Top-level navigations are gated with `Fetch.enable` on Document requests: loopback is allowed, any other origin pauses until the user confirms it natively (once per origin per session), and a refusal fails the request. Subresources and API calls of an approved page are not filtered (the page needs its APIs); the browser is signed out, has no extensions, no Orbyte cookies or credentials, and its content is untrusted pixels. Downloads are not enabled. Tab limit 8. Frames flow only while the viewer is open.
Impact: new channels `preview:open`, `preview:fullscreen`, `chrome:open|status|tab|go|nav|input|close` and event `chrome:frame`; no dependency; idle cost zero when the viewer is closed. Residual risk: an approved origin's page can run in the Chrome process; the profile is deleted on close.

### Phase 5: undo checkpoints survive restart (2026-11-18)
- **Problem.** `createTaskRunner` kept `{engine, id}` per chat in a Map, and the engine held each patch's prior content. A restart lost every undo.
- **Where contents live: the existing SQLite DB** (`task_checkpoints`, migration v8). Alternatives rejected: files under userData (a second store to scrub, back up and keep consistent with the DB) and a git stash/shadow repo (new process surface, and a worktree is not a sandbox). The DB already has backup, secure-delete and safe-mode handling. No new dependency.
- **Row:** `id, task_id, seq, path (workspace-relative), before_content (NULL = the patch created the file), new_hash, created_at`. `new_hash` is the hash the agent's write produced; undo compares it to the file now, so the CONFLICT rule is identical to `PatchEngine.revert`.
- **Bounds.** Each prior content ≤ 1 MB (the IPC write cap). Per chat ≤ 16 MB and ≤ 200 rows persisted; when over, the **oldest** persisted rows are dropped (undo is newest-first, so recent work stays undoable). A checkpoint that cannot be persisted is still held in memory for this run and recorded as `checkpoint.not-persisted`; it is lost on restart, and that is disclosed.
- **Sensitive paths** (`isSensitivePath`: `.env*`, lockfiles, `.github`, ...) are **not persisted**: their old contents may hold secrets and the DB is not encrypted. They stay undoable in-session only.
- **Safety unchanged.** Undo goes through `Workspace.read/write/remove`, so the path policy (no escape, `.git` writes refused, realpath check) applies to DB-sourced paths too. Rows are re-validated with Zod when loaded. A chat can only be undone from the folder it was created in (workspace key compared). Rows are deleted after a successful revert; skipped ones stay for a later retry.
- **Risk.** Migration number 8 may collide with another branch that adds a migration; renumber on merge.

### Phase 6: Proof Mode results survive restart (2026-12-02)
- **Problem.** A proof run (lint, typecheck, test, build) returned its result to the caller and kept nothing, so the evidence was gone after a restart.
- **Where:** the existing SQLite DB, table `proof_runs` (migration v9): `id, project_id, started_at, verdict, result_json`. Not Flight Recorder events: those are keyed to a chat (task) and append-only, and a proof run belongs to a project. A fake task per run would pollute the chat list. No new dependency.
- **Content.** The stored JSON is the `ProofResult` that `proof.ts` already bounds (evidence cut, passed through the redactor). It is validated against the schema on the way in and again on the way out; a damaged or tampered row is skipped, never returned.
- **Bounds.** Newest 50 runs per project id; older rows are deleted in the same call. Another project's rows are never touched.
- **Failure behaviour.** Recording never fails a run: any storage error (safe mode, read-only DB, missing table) is swallowed and the run still returns its result.
- **Access.** `proof:history` (read permission, Zod-validated `limit` 1 to 50, allowed in safe mode because nothing runs). The project id comes from the project context, not from the renderer.
- **Panel and cleanup (2026-12-03).** `ProofPanel` loads the last 10 runs on open and shows the newest stored one marked "Stored result from <time>" (never as a fresh run), with chips to open earlier runs; a new run replaces the view and reloads the list. Closing a project deletes its `proof_runs` rows (`proofHistory.clear`, called from `projects:close` only when the project was actually closed). Tests: `tests/unit/renderer/proof-panel.test.tsx`, `clear` case in `tests/integration/proof-history.test.ts`. The `projects:close` wiring itself is not covered by an automated test.
- **Not done.** Nothing else. Merged with the Phase 5 branch on 2026-12-03: `task_checkpoints` is v8 and `proof_runs` is v9.

### Phase 10: packaged smoke and soak re-run (2026-12-02)
- Packaged smoke exit 0, startup 1234 ms. Soak about 27.8 min, 52 cycles, working set 476 to 269 MB (peak 490, budget 600), max CPU 0.52% (budget 2%), heaps flat, `crashed: false`.
- The soak's exit 1 was a script bug: its own `app.close()` triggered the `close` listener that marks a crash. Fixed with a `closing` flag in `scripts/soak.cjs`; a 1-minute re-run exits 0 with empty stderr. The 27.8-minute figures above stand (the run's metrics were never in question). A real mid-run crash still exiting 1 is not tested.

### Excalidraw drawing board for `.excalidraw` files (2026-12-03), one new dependency
- **Request.** User: use Excalidraw (open source) for every diagram, with all its features and the drawing board. Dependency added: `@excalidraw/excalidraw` 0.18.1 (MIT). It brings React-compatible UI, the toolbar, library, export and its own fonts.
- **Where.** `ExcalidrawEditor.tsx`, loaded with `React.lazy` only when a `.excalidraw` file is open, so startup and idle cost are unchanged (R24). The scene text lives in the workspace store like any file: edits become the draft (debounced 250 ms, only on a real scene-version change), Ctrl+S writes it through the normal save path. "Show source" switches to the Monaco view of the same draft. A file changed from outside (an agent wrote it) is re-applied without remounting. Invalid JSON falls back to the source view.
- **CSP unchanged.** `app://orbyte` keeps `font-src 'self'`, `connect-src 'self'`, `script-src 'self'`. Excalidraw's fonts (about 14 MB of woff2) are emitted by a small Vite plugin to `/excalidraw-assets/fonts/` and also served by a dev middleware (path-checked, `.woff2` only). `excalidraw-assets.ts` sets `window.EXCALIDRAW_ASSET_PATH` and wraps `FontFace` so any off-origin source is dropped: nothing is fetched from a CDN.
- **Downloads stay blocked** (`will-download` is still prevented). Excalidraw exports through the File System Access picker (`showSaveFilePicker`, a native dialog), not a download link, so no allowance was needed. A will-download exception was tried and reverted.
- **Known degradation.** Excalidraw's glyph subsetting uses `new Function` (WebAssembly loader), which the CSP refuses (no `'unsafe-eval'`, deliberately not added). It logs "Skipped glyph subsetting" and exports with full fonts. PNG and SVG export both verified.
- **Agent side.** A diagram request (`DIAGRAM_REQUEST` in `src/main/agent/diagram-hint.ts`) adds a short instruction to the seed through the existing `skillContext` hook (recorded as a `skills.used` "Excalidraw diagrams" event): write a `.excalidraw` JSON file with the required element fields and text/arrow bindings. `tasks.ts` is not touched.
- **Tests.** Unit: scene helpers (8, jsdom), diagram hint. e2e `tests/e2e/excalidraw.spec.ts`: open, draw and save back; local font loaded; PNG and SVG export under the strict CSP with no failed requests. Library persists in `localStorage` only.
- **Not verified.** Mermaid-to-Excalidraw, real agent runs producing a diagram (only the seed text is tested), collaboration (not offered; no network), dev-server CSP with the font middleware, behaviour in the packaged installer.
- **Risk.** Bundle and installer grow by the lazy chunk and about 14 MB of fonts; the editor chunk is not on the startup path.

### Phase 10: Electron fuses set in the build (2026-12-03), no new dependency
- **Finding.** Reading the packaged exe with `@electron/fuses` (already installed through electron-builder) showed the Electron defaults: RunAsNode, `NODE_OPTIONS` and `--inspect` handling all ENABLED, so anyone who can launch the exe could run arbitrary Node code or attach a debugger with Orbyte's privileges.
- **Change.** `build.electronFuses` in `package.json`: `runAsNode`, `enableNodeOptionsEnvironmentVariable`, `enableNodeCliInspectArguments` and `grantFileProtocolExtraPrivileges` off; `onlyLoadAppFromAsar` and `enableEmbeddedAsarIntegrityValidation` on. Checked that nothing in `src` uses `ELECTRON_RUN_AS_NODE`, `process.execPath` or a spawned Electron-as-Node (the voice worker is a `utilityProcess`). `enableCookieEncryption` left off because it changes how stored cookies are read and Orbyte keeps no session cookies of its own.
- **Impact.** Playwright (and `scripts/soak.cjs`) attaches through the Node inspector, so it cannot drive the hardened exe. For packaged checks, flip `EnableNodeCliInspectArguments` back on in a copy (`flipFuses`); never in the shipped build. The hardened build starts normally (window ready in 560 ms) and terminal (node-pty) and the Excalidraw board work in it.
- **Not verified.** Auto-update and code signing (none configured); the installer was built, not installed.

### Notepad with voice dictation (2026-12-03), no new dependency
- **What.** A "Notes" view (rail button, lazy-mounted on first visit) with a plain text area saved as `NOTES.md` at the project root, so notes are versioned with the project and visible to the agent like any file. `.orbyte/` was not used because it would need a directory created.
- **Saving.** Debounced autosave (800 ms) plus save on blur and on leaving the view, through the existing `workspace.read`/`workspace.write` with the `expectedHash` check. The file is created only on the first edit (create-only write). If it changed on disk meanwhile the text stays on screen, nothing is written, and the user picks "Keep mine" or "Load disk version". Outside edits are picked up on `workspace:changed` only when there are no unsaved changes.
- **Voice.** The existing `useDictation` hook (on-device Parakeet through the `voice-worker`); partial and final text are spliced in at the caret, and the accurate pass replaces the live text unless the note was edited since. The shared meter and download/error notes moved to `DictationNotes.tsx` and are reused by the task composer.
- **Fix found on the way.** The voice worker's events go to every listener, so with the composer and the notepad both mounted, text dictated into one would also land in the other. `useDictation` now acts only on a session it started itself (`owns` ref); a unit test covers it.
- **Tests.** Unit: splice/appendLine (`notepad.test.ts`), the panel (load, not-found, create-only then hash-checked save, conflict both ways, outside change) and dictation ownership (`notepad-panel.test.tsx`); e2e `tests/e2e/notepad.spec.ts` (autosave to NOTES.md, outside edit reload, mic off until pressed, no CSP violation). Full vitest 1015 passed.
- **Not verified.** Real speech into the notepad (the microphone and model were not driven; only the hook's logic is tested), the packaged installer, very large notes (capped at 200,000 characters in the editor).

### Image and video attachments for the agent (2026-12-03), no new dependency
- **What.** The composer takes images and videos (attach button, paste, drag and drop). The renderer downscales pictures (longest side 1568 px) and turns a video into at most 8 still frames (1024 px, evenly spread); only these small encoded images cross IPC. Up to 12 pictures per message. A video is frames only: no audio, no ffmpeg.
- **Main side.** `src/main/agent/attachments.ts` re-checks the bytes by magic number (declared type never trusted; SVG and anything else is refused), caps 24 MB decoded, saves to `<userData>/attachments/<uuid>/`, and seeds lines telling the agent to open each path with its Read tool (which shows the picture). The CLI gets `--add-dir <that folder>` (Claude Code; skipped in isolated mode) and Antigravity gets it before `--conversation`. Follow-up turns pass the earlier folders too. Nothing is uploaded by Orbyte. Folders older than 3 days are purged at startup; a failed start removes its own folder. `attachments.added` is recorded as an event.
- **Providers.** Only Claude Code and Antigravity can view images; the composer disables attaching for other providers (Gradio Spaces cannot run tasks or see images) and says why.
- **CSP.** `media-src blob:` added in dev (`window.ts`) and `PRODUCTION_CSP` (`protocol.ts`) so a `<video>` can decode a blob URL for frame sampling. Scripts, workers, frames and images are unchanged; the CSP unit test now pins that `blob:` appears only in `media-src`.
- **Architecture diagrams.** For a diagram request that is about the project (project, codebase, repo, architecture, modules, entire, whole...), `diagramContext` adds an EXPLORE instruction after the Excalidraw hint: read the real folders, manifest, entry points and imports with Read/Glob/Grep first, draw only what was found (about 8-25 boxes, grouped, arrows with direction) and say so when something is a guess. Orbyte does not scan the project itself; the agent does, guided by this text.
- **Tests.** Unit: `attachments.test.ts` (sniffing, names, save/limits, lines, purge, request schema), `tests/unit/renderer/attach.test.ts` (kind, frame times, sizing), diagram hint, protocol CSP; integration: `--add-dir` for agy and Claude Code (and absent when isolated); jsdom composer (chip, empty prompt allowed, images sent, removal, error, provider gate).
- **Verified (2026-12-03, real Claude Code, throwaway fixture project, `tests/e2e/real-attach.manual.ts`).** Image: the agent read "TANGERINE-4821" from an attached PNG through the real composer, main-process save and Read path. Video: a 3 s WebM became 3 frames (0.1 s, 1.5 s, 2.9 s) and the agent listed FIRST-LLAMA then SECOND-OTTER, and said itself that it saw only 3 frames and heard no audio. Whole-project diagram: the agent explored the files, wrote `docs/architecture.excalidraw` (21 elements) naming all 5 real modules; it was written only after Approve. Playwright e2e: 67 passed.
- **Fixes found by that run.** (1) A video gets at least 3 frames (one per 3 s, max 8), spread from the start to the end; a recorded WebM reports `duration = Infinity`, so the renderer seeks to the end to learn it. The badge says "1 frame" or "N frames". (2) The diagram hint suggests `docs/<topic>.excalidraw`, but a new file in a missing folder failed with "Parent folder does not exist". The patch engine now creates the missing folders (each level through the workspace policy, only on apply after approval); the agent had been working around it by retrying at the project root.
- **Not verified.** Antigravity with attachments, real video decoding of an MP4/MOV in the packaged app (the real run used a WebM), and the installer.
- **Risk.** Pictures in the app data folder persist up to 3 days and may contain sensitive screenshots; the agent reads them with its own permissions. Large videos are slow to sample (15 s open timeout, 250 MB cap).

## 2026-12-03 - Browser tab (user-directed relaxation of R29)

- **Request.** The user wants the in-app browser to "work normally like a browser": sign in to YouTube and play music, use Amazon, and so on. The earlier rule (R29: other sites are not allowed in the app) stays true for the Preview and the Live Chrome (throw-away, signed-out). This entry is an explicit, user-directed exception limited to a separate Browser tab, like the 2026-11-17 live-chrome entry. Preview keeps its supervised-origin allow-list.
- **Design.** Main-process `WebContentsView` tabs (`src/main/browser.ts`) in one persistent partition `persist:orbyte-browser`, so logins survive a restart. The renderer (`BrowserPanel.tsx`) sends only intent (address, tab and navigation actions) and the placeholder rectangle (CSS px; main multiplies by the window zoom factor). Every channel is Zod-validated (`src/shared/schemas/web.ts`). No new dependency.
- **Rules (pure and unit-tested in `browser-policy.ts`).** http(s) only and no credentials in a URL (typed `javascript:`, `file:`, `data:`, `view-source:`, `chrome:` are refused; a main-frame redirect or navigation to them is cancelled). Anything that is not an address becomes a Google search. Permissions: only copy-to-clipboard; camera, microphone, location, notifications, MIDI, USB, HID, serial, fullscreen are denied. Downloads are blocked with a notice. `window.open` of a web URL opens a tab; anything else is blocked. Pages run sandboxed with no preload, no Node, no `webview`. A Chrome user agent without Electron/Orbyte tokens so sites serve normal pages.
- **Separation from the agent.** No tool, MCP server or IPC channel returns page text, titles beyond the tab strip, cookies or storage to a model. The saved profile is on disk only in Electron's partition folder. "Clear data" asks through a native dialog, then wipes storage, cache and auth cache and closes tabs.
- **Native-view caveats.** A native view paints above the DOM, so the renderer hides it while any dialog, menu or the start page is showing, or when the panel or project is not on screen (checked in `tests/e2e/browser-tab.spec.ts`). Hidden tabs stay alive, so music keeps playing after switching views. The app-wide window hardening (app origin only) skips these views through a `creating` flag, otherwise it would block every web origin.
- **Known limits (to be reported, not hidden).** No Widevine, so DRM video (Netflix, some Prime/Spotify video) does not play. Google may refuse sign-in in an embedded browser. A popup is opened as a tab without `window.opener`, so popup-based sign-in that needs the opener may fail.
- **Risk.** Page content is untrusted and sits in the same window as the IDE; it is isolated by process, session and no preload, but a sandbox or Chromium bug in a signed-in browser is a larger exposure than the signed-out Live Chrome. Do not sign in to sensitive accounts you would not use in an ordinary browser.

## 2026-12-03 - Chat layout toggle (IDE <-> Chat)

- **Request.** A toggle between the normal IDE layout and a chat-first layout like the reference app: conversation in the middle, a docked right pane with tabs. Confirmed with the user: use Orbyte's own Assistant pane in the middle, and a right pane with Draw, Browser, Notes and Preview tabs and a Full width button. The normal IDE layout is unchanged.
- **Design.** Renderer-only, no new IPC and no dependency. `App.tsx` keeps a layout preference (`layout-mode.ts`, localStorage `orbyte:layout-mode`, `{layout, side}`) and sets `data-view='chat'` on the workbench, so none of the per-view rules apply. Revised after the user's feedback to follow the reference more closely: in Chat there is no icon rail; the pane tabs (Draw, Browser, Notes, Preview) sit at the top right of the title bar next to the IDE/Chat toggle and a Settings gear (the rail's job). The open tab is an accent pill; clicking it, or the pane's x button, closes the pane (`data-sideclosed`) and the Assistant takes the full width; clicking a tab reopens it. The pane header shows the pane name, Full width/Split view and x. The Assistant's conversation list is restyled in chat mode: a search box with a + button, a project header (letter avatar and name), then the chat rows; the Context card, empty Approvals card and the big New Chat button are hidden there (CSS only; they stay in IDE mode). The title bar's third column is now `minmax(max-content, 1fr)` so the tabs never overlap the search pill. Below 1100px the tabs are icon-only.
- **Native Browser view.** It paints above the DOM, so `BrowserPanel` now also hides it while a divider is being dragged (`[data-resizing]`), and re-shows it when the drag ends.
- **Narrow windows.** At 600px and below the two panes stack.
- **Verified.** typecheck; `layout-mode.test.ts`; `task-list-handlers.test.ts` (filters by folder, case-insensitive, none without a folder); `project-api.test.tsx`; e2e `layout-mode.spec.ts` (per-folder group, empty state, a chat under its folder, + for a new chat, toggle, top-right tabs, no rail in Chat, close/reopen pane, Full width, persistence across a restart, native Browser view bounds beside the Assistant, hides on Notes and on IDE); shell and browser-tab e2e still pass.
- **Per-folder chat tree (second revision).** The user pointed out the sidebar showed one long list of all chat history; in the reference, opening a folder creates a group and each group holds only that folder's chats, with a + for another chat. Root cause: `tasks:list` was not project-scoped, so every pane listed every chat of every folder. Fix at the source: `tasks:list` now takes the project id (`scopedNone`, `SCOPED_TASKS` in `project-api.tsx`) and main returns only tasks whose `workspaceId` matches the folder (`taskListHandlers` in `agent/handlers.ts`; no folder open returns none). The workspace key helper moved to `agent/workspace-key.ts` so both `tasks.ts` and the handler share it (the only edit to `tasks.ts` is that import swap). `Root` in `main.tsx` provides `ProjectsContext` (open folders, current, each folder's chats, select, add) and `ProjectView` provides `ProjectIdContext`. `ChatTree.tsx` renders one group per open folder (avatar, name, +, that folder's chats, delete with confirm) and an Open folder button. Opening a chat in another folder selects that folder, then sends a window event (`orbyte:open-chat`) that only that folder's pane acts on, since every pane stays mounted with its own open chat; deleting sends `orbyte:chat-deleted`. The old flat list stays for the other layouts (wrapped as `.hist-flat`, hidden in Chat) and is now also per-folder.
- **Not like the reference.** No History/Code tabs; the tab is called Draw, not Board; Orbyte's own title bar is kept; maximum 4 open folders (existing project limit).
- **Not verified.** Real pointer hit-testing over the native view during a divider drag (Playwright cannot prove it); the layout in other open projects updates only on their next toggle or restart (each project has its own shell, sharing one stored preference).

### Chat layout round 2: Open folder, rename/remove, Skills, usage (2026-12-04)
- **Open folder was broken.** `Root.add()` called `projects.open()`, which only creates an empty project context and never showed the picker. It now reuses a project that has no folder, else creates one, then runs that project's workspace store `openFolder()` (the only call that shows the picker). Cancelling the picker closes a project that was just created, so nothing is left behind.
- **One add-project spot per layout.** IDE shows the bottom `ProjectTabs` strip with its +; Chat hides it and uses the sidebar's Open folder button (`layout` is read in `Root` from the shared store).
- **Rename and remove.** Each folder group in `ChatTree` has a "⋯" menu: Rename and Close folder. Rename is a display alias only (localStorage `orbyte:project-names`, keyed by folder name, `project-names.ts`); the folder on disk is never renamed. Close folder calls `projects:close`; the default project can now be closed too (`WorkspaceSession.close()` releases its folder, and the renderer store resets with `folderClosed()`). Closing asks for confirmation only when the project has running agents or terminals. The layout preference is now one shared module store (`layout-mode.ts`, `useSyncExternalStore`), so every project's shell follows a toggle at once; this replaces the earlier "other projects update on next toggle" limitation.
- **Skills in Chat.** `skills` is a side area next to Draw, Browser, Notes and Preview; it shows the project memory status (`ContextPanel`, re-read when the folder changes) above `SkillsPanel`.
- **Usage meters.** `UsageMeters.tsx` shows Claude Code's session (5h) and weekly windows and Antigravity's token counts. Antigravity reports tokens only, so no percentage or limit is shown for it.
- **Tests.** `tests/unit/project-names.test.ts`, the shared-store case in `layout-mode.test.ts`, `tests/unit/renderer/usage-meters.test.tsx`, a `close()` case in `workspace-ipc.test.ts`, and two Playwright cases in `layout-mode.spec.ts`.
- **Not verified.** The picker dialog itself under a real pointer (e2e resolves it with `ORBYTE_E2E_WORKSPACE`); reuse of the default project after the main-process session `shutdown()`; real usage numbers from a live Antigravity account.

### Chat layout polish loops (2026-12-04)
- Plain `<button className="btn">` and `ghost small` controls had no CSS (Draw bar, Skills set-up, Preview/Chrome address bars, Browser "Clear data"); they are now styled and the Preview address forms sit on one row.
- Project tabs show the folder name (or its alias), the default project tab can be closed once it has a folder, and a folder opened inside any project refreshes the project list (`orbyte:folder-changed`) so its dot turns green.

## 2026-12-04 - Notion to-do sync (round 3)

Optional, per-project sync between the project to-do list (`TODO.md`) and one Notion database. Main process and preload bridge only; `src/main/notion/notion.ts`, `src/shared/schemas/notion.ts`, six `notion:*` channels.

- **Why optional and opt-in.** Orbyte works fully without it. Nothing is sent to Notion until the user pastes a token, links a database, and presses sync. There is no background sync. Notion is the only extra host and it is reached only from the main process, only at `https://api.notion.com/v1` (R29 stays otherwise in force: no other sites, no new dependency, redirects refused, 20 s timeout, 4 MiB reply cap, every reply Zod-validated).
- **Why a pasted internal-integration token and not OAuth.** OAuth needs a registered public Notion integration with a client secret and a redirect/callback endpoint, which a local desktop app cannot keep secret and which would add a hosted component. An internal integration secret is created by the user in their own Notion, scoped to the pages they share with it, and revocable there. It is stored through the existing secrets store under providerId `notion` (OS-encrypted, redacted from logs, never returned to the renderer; `status` only reports connected, the workspace name and the linked database title). Notion shows the token once, so the user pastes it once.
- **Why a title-matching merge and no deletion sync.** TODO.md items have no stable id and Notion pages have no field Orbyte owns, so items are matched by normalized title (trim, collapse whitespace, lowercase). Per title the merged state is done if either side is done: a checkbox only ever moves towards done, so un-ticking on one side is reverted by the next sync. Items on only one side are copied to the other. Deletions are never propagated: removing an item locally does not remove the Notion page, and it comes back on the next sync. Without ids, "missing" cannot be told apart from "renamed" or "not yet synced", so propagating a delete could destroy data on a guess. Duplicate titles collapse to one merged state (one Notion page is created per title, all existing copies are patched to the merged state).
- **Safety limits.** Link is stored in `.orbyte/notion.json` (database id, title, column names; no secret) per workspace root. Sync is sequential, paced (350 ms between writes), and stops at the first error, including HTTP 429 (mapped to `BUSY` with the Retry-After seconds); a re-run is idempotent. A database with more than 500 pages is refused (`TOO_LARGE`) rather than read partially, because unread pages could be created again as duplicates. At most 500 items are returned to the renderer; Notion-only items beyond that are counted in `skipped`. Archived and untitled pages are ignored. Titles are clamped to 300 characters. Linking needs one title column and one checkbox column and says so if the checkbox is missing.
- **Tests.** `tests/unit/notion.test.ts` uses a fake fetch and an in-memory fake Notion server (no network): connect success and 401, URL/id parsing, missing checkbox, the sync matrix (only-local, only-Notion, done in each direction, duplicates, pagination, 429), token absent from every return value, error and request body, only `api.notion.com` fetched, and Zod rejection of malformed replies.
- **Not verified.** Nothing has run against a real Notion workspace: the request and response shapes follow the Notion API docs (version `2022-06-28`) and are exercised only against the fake, so real-world differences (rich-text titles split across segments, formula/rollup columns, database `data_sources` changes in newer API versions, actual rate limits and Retry-After values, a database shared with the integration through a parent page) are untested. The renderer UI and the to-do list wiring (the renderer must scope the `notion` namespace so `projectId` is injected) are out of this change.

## 2026-12-04 - Round 3: Browser rail, live diff, to-do (renderer)

- **Browser tab rail (Arc-style).** Vertical tab list at the side of the Browser panel instead of a horizontal strip; same tab model and same allowed-site rules as before (R29 unchanged, no new dependency).
- **Live edit view.** When the agent writes a file, the editor opens it and highlights the changed lines against the previous text (`src/renderer/src/line-diff.ts`, a small line-level LCS diff, unit-tested). It is a display only: nothing is applied or approved by it, and diff approval still does not authorize commands or network.
- **To-do is a tab inside Notes, not a new panel.** `NotesArea` holds Notes (NOTES.md) and To-do (TODO.md) so the side-area set and the layout-mode persistence are unchanged. TODO.md is a plain `- [ ]` checklist: versioned with the project, readable by the agent, and per project by construction. Every change re-reads the file and writes with the hash it just read, so a concurrent edit is merged (or reported as a conflict), never overwritten.
- **Voice commands.** Reuse the existing on-device dictation; only the `final` text of a phrase is acted on. "add X", "finish/complete/done the second one", "delete the last one", "reopen X", "clear completed". A phrase that is not a command lands in the input box instead of being guessed at; an unknown target says so and changes nothing.
- **Restyle scope.** The existing token set already gave both layouts a consistent look, so this round polished instead of rebuilding: the To-do list (Notion-like rows, completed group, progress bar), the Notes/To-do segmented tabs, and the Browser rail. Layout positions were kept so the user's saved mode and side-area choice keep working.
- **Tests.** `todos.test.ts`, `line-diff.test.ts`, `renderer/todo-panel.test.tsx`; `layout-mode.spec.ts` now selects the side tab by `.side-tab` because the Notes area has its own "Notes" tab.
- **Not verified.** Real Notion sync (see the entry above); voice commands against a real microphone; the live-diff highlight against a real agent run.

## 2026-12-04 - Session side panel (Claude-app parity), renderer only

- **What.** `SessionPanel` replaces the standalone "Project memory" block at the top of the Skills side area. Sections follow the Claude app: Environment (this computer, folder, branch with "Copy branch name", Instructions, Memory), Context meter, Connectors, Outputs, Changes, Background tasks. Everything reads existing IPC (`git.status`, `tasks.list`, `providers.list`, `workspace.read/write`, the `tasks:usage`/`tasks:progress`/`workspace:changed` events); no new channel, dependency or main-process code.
- **Instructions.** Edits `CLAUDE.md` ("Everyone on this project") or `CLAUDE.local.md` ("Only me") through the normal workspace write with `expectedHash`, so a file changed on disk is reported as a conflict, not overwritten. Nothing is added to `.gitignore` automatically; the dialog says to do it.
- **Memory.** The existing `ContextPanel` is shown in a dialog unchanged.
- **Honest limits.** "Connectors" lists the configured model providers, not MCP connectors (Orbyte has no connector channel). "Outputs" is the list of new (untracked/added) files in git status, not a record of what the agent produced. The context meter shows only after a CLI reports usage. "Open in terminal" from the branch menu is not included yet.
- **Remote Control** was tried and then removed at the user's request (2026-12-05); nothing of it remains in the app.
- **Tests.** `tests/unit/renderer/session-panel.test.tsx` (fake bridge). Not verified: appearance in the running app against a real project.


## Remote Control abandoned and removed (2026-12-05)
- The user dropped the phone remote-control idea (a free relay host could not be settled). Removed the relay, the main-process remote module, its IPC channels, the device-table migration (never applied to the real database), the panel and all tests. The Session panel stays. A backup of the removed files is outside the repo in the session scratchpad only.

## 2026-12-05 - Design system v2 (renderer, CSS-led)

- **Why.** The user asked for every screen, font, icon and setting to be redesigned toward the reference images in both themes. The previous tokens were flat and uneven between panels, so the look was rebuilt as a system instead of per-screen patches.
- **Three-layer tokens** in `tokens.css`: primitives (ink and slate scales, accent hues, radii, spacing, type, durations) → semantic tokens per `[data-theme]` (surfaces 0–3 and raised, borders, text, status, diff, scrim) → component styles. `[data-accent]` blocks still define only `--accent-solid` and `--accent-on`, so accent isolation holds.
- **Override layer** `src/renderer/styles/design-v2.css`, imported after `app.css`. It sets visual properties only (colour, border, radius, shadow, type, spacing, one icon stroke weight of 1.75). No DOM class name, aria label or layout position changed, so existing selectors and saved layout preferences keep working. Reduced-motion is honoured.
- **Astryx wrapper fix.** The Astryx `<Theme>` renders `div[data-astryx-theme]` that forced black text and `color-scheme: light dark`, which made dark-theme text unreadable. The first rules in `design-v2.css` re-anchor colour and `color-scheme` on `data-theme`. Unlayered consumer CSS wins over Astryx's layered CSS, so no Astryx code is touched.
- **Contrast.** `tests/unit/theme-tokens.test.ts` flagged accent buttons (white on the original blue/red/green/purple/pink/teal), the strong border and light muted text. Those colours were darkened until the test passed: accents about 2–4% darker, light `--slate-500` and both `--border-strong` values adjusted. Amber and mono were already passing.
- **Impact.** Accent colours are slightly deeper than before; Monaco, xterm and Excalidraw pick up the new surfaces through the existing `data-theme` observer. No dependency added.
- **Verification.** Typecheck clean; `theme-tokens` 76 pass; Playwright session-panel, layout-mode, context-panel, shell, claude-ui and workspace specs 39 pass; screenshots of IDE, Chat, Settings, Notes, Browser, Skills, Draw and Preview in both themes were looked at. In a full vitest run one git integration test (`undoes a root commit`) timed out under load and passed alone. Not verified: Excalidraw's internal chrome in dark, every settings sub-screen, other accents' appearance beyond contrast.

## Design system v3 — Warp-inspired flat shell (2026-12-05)
**Decision:** Replace the floating-card v2 chrome with a flat, full-bleed, hairline-divided shell modelled on Warp's published design (themes repo, `builder.rs`, docs).
**Rationale:** The user asked for a complete redesign referencing Warp. Warp derives surfaces from background/foreground/accent, uses 4px radii, 1px borders, a mono-first terminal and a single accent; we mirror that without copying assets.
**Changes:**
- `tokens.css`: neutral ink/slate scales (no blue cast), `--gap: 0`, radii 3/4/6/8/10, panel radius 0, Hack-first mono stack, new `--term-*` ANSI tokens per theme (dark pastel, light darkened for contrast). Accent tokens unchanged.
- `design-v2.css` renamed `design.css` (import in `main.tsx` updated); new "Warp shell" section: no shadows/glows, hairline pane dividers, 7px splitter hit areas over the hairline (needed because the gap is now 0), rail active state = 2px accent edge, tab underline in accent, rectangular mono chips, centred command palette, 24px mono status bar, tabular-nums meters, `.tile-grid` heat tiles (from the dashboard reel's idea).
- `TerminalPane.tsx`: xterm theme now maps the 8 ANSI colours from `--term-*`.
**Impact:** Visual only; no IPC, dependency or data changes. Selectors used by e2e tests were not changed.
**Verification:** typecheck clean; `theme-tokens.test.ts` 76/76; unit 612/612; Playwright 75/75; full vitest has 1–2 load-flaky integration failures (pty kill, mission-runner worktree recovery, git-g1) that pass when run alone.
**Not verified:** the dashboard reel's visuals could not be viewed (only its caption was retrievable); Excalidraw dark chrome, accent hues other than blue, and Settings sub-screens were not individually reviewed.

## 2026-12-08 - Claude Code IDE bridge (`ws` dependency)

**What.** `claude` started in an Orbyte terminal connects to Orbyte as its IDE (like the VS Code extension): its proposed edits open in the editor's inline review (`ProposedDiff`, per-change checkboxes) as "Claude Code (terminal)" with Accept / Reject, and the open file and selected lines are sent to it. Code: `src/main/ide-bridge/` (`server.ts`, `protocol.ts`, `lock-file.ts`, `locate.ts`), `ide:*` channels, `src/renderer/src/ide-bridge.ts`, Settings → Claude Code switch (default on), "Claude Code connected" in the status line, Ctrl+Alt+K in the editor @-mentions the selection.

**Dependency.**
| Package | Version | Why | Impact |
|---|---|---|---|
| ws | 8.23.1 | The CLI speaks MCP over a WebSocket (subprotocol `mcp`) to the IDE; Node 24 has a WebSocket client but no server | Main process only, externalized in the build. No install script (npm 11 allow-scripts unaffected). Optional native add-ons (`bufferutil`, `utf-8-validate`) are not installed; ws falls back to JS |
| @types/ws | 8.18.2 (dev) | Types | — |
Alternative considered: a hand-written RFC 6455 server on `node:http` upgrade. Rejected: framing, masking, fragmentation and close handling are easy to get wrong in security-relevant code.

**Protocol, as verified** against claude 2.1.325 (bundle strings plus one real run): lock file `<CLAUDE_CONFIG_DIR or ~/.claude>/ide/<port>.lock` with `{workspaceFolders,pid,ideName,transport:"ws",runningInWindows,authToken}`; `CLAUDE_CODE_SSE_PORT=<port>` makes the CLI pick that lock regardless of folder. Real run: the CLI connected to `127.0.0.1:<port>` with subprotocol `mcp`, header `x-claude-code-ide-authorization`, **no Origin header**; one JSON-RPC message per text frame; sequence `initialize` (protocolVersion `2025-11-25`) → `notifications/initialized` → `ide_connected {pid}` → `tools/list` → `closeAllDiffTabs` at startup → `getDiagnostics {uri}` and `getDiagnostics {}` around the edit. From the bundle (not seen live): `openDiff` is called only while the CLI is asking permission for Edit/Write and its `diffTool` setting is `auto` (the default); the terminal prompt and the IDE race, the loser's tab is closed with `close_tab`. Answers: `FILE_SAVED`+text → the CLI turns the text into its tool input and **writes the file itself** (so Orbyte never writes); `DIFF_REJECTED` → deny; `TAB_CLOSED` → the CLI proceeds with its own proposal, so Orbyte never sends TAB_CLOSED for "user closed the review" (closing only hides it; the terminal prompt still decides). A saved text equal to the original is treated by the CLI as a rejection.

**Security.** Loopback only, random port, 32-byte random token; the upgrade is refused (401/400/403) without the exact token (constant-time), without the `mcp` subprotocol, with any Origin header, or with a Host other than this port; 12 MiB message cap, binary frames and batches refused, max 4 clients; every message and tool argument is Zod-validated. openDiff paths must resolve inside an open workspace under the write rules (no links/junctions, no `.git`). Accept is a `write` IPC permission (blocked in safe mode); the bridge does not start in safe mode. Terminals get `CLAUDE_CODE_SSE_PORT` only from Orbyte (an inherited value is stripped). Lock files: written atomically (temp + rename, mode 0600), removed on stop/quit/`exit`; Orbyte never opens another IDE's lock file — stale cleanup at start uses its own ledger (`userData/ide-locks.json`: port, pid, mtime, size) and deletes only a listed file whose process is gone and whose mtime and size still match. Test/E2E runs (`ORBYTE_USER_DATA_DIR`) keep locks under userData; `ORBYTE_IDE_LOCK_DIR` overrides in dev builds only.

**Tests.** `tests/unit/ide-lock-file.test.ts`, `tests/integration/ide-bridge.test.ts` (fake MCP client over a real socket: rejection matrix, JSON-RPC errors, openDiff accept/keep/reject/close_tab/disconnect, notifications), a ProposedDiff case in `tests/unit/renderer/proposed-diff.test.tsx`; `shell.spec.ts` bridge namespace list now includes `ide`.

**Not verified.** openDiff from the real CLI: the user's own Claude Code settings auto-allowed the edit, so the real run edited without a permission prompt and never opened a diff (the second allowed run was used up by a harness that answered the folder-trust prompt wrongly). Not seen live: FILE_SAVED handling with narrowed (kept-blocks) text, the request timeout for an openDiff left open a long time, `selection_changed`/`at_mentioned` effect in the CLI UI, the status chip in the running app. Diagnostics are always empty.

## 2026-12-08 - Agent replies, lean chat turns, to-do tools, live boards, two mission workers

**Reply bug (root cause, from the recorded Claude transcript).** Claude Code 2.1.325 answered in prose and then appended a fenced `{"type":"final","message":"Cannot complete task: …"}` status line; `extractTurn` took the outermost `{…}` and dropped the prose, so the user saw the third-person summary. The act-mode envelope (`message says what you did`) invited exactly that. Fix: mixed replies keep the substantial prose (≥40 chars and longer than the envelope message); act mode no longer asks for JSON (lenient parse); propose envelopes say the message is written to the user; the user message now comes after the context. The switch handoff explains Claude Code / Antigravity, the injected copy drops the turns already in the seed, other-agent replies are labelled, and Orbyte's own `.orbyte/context/local/` writes are no longer reported as agent edits.

**Lean chat turns (setting `leanChat`, default on).** Propose-mode Claude runs add `--tools Read,Glob,Grep --disable-slash-commands --strict-mcp-config` (flags in `claude --help` 2.1.325; Orbyte MCP tools still listed in the real init event). Measured on one real "hi" each: 50,526 input tokens before (32 built-in tools, 125 skills, 42 MCP servers) vs 10,483 after. Act mode is unchanged. agy 1.5.26 gets `--disable-slash-commands`; one real run still used 21,566 input tokens, so agy's own prompt dominates and Orbyte has no flag to cut it.

**To-do tools.** `todo_list`, `todo_add` (allowed without a prompt: appends one open item), `todo_complete` (not in --allowedTools, so the CLI permission prompt / Orbyte dialog decides; denied in propose mode, where a TODO.md patch is the route). Same TODO.md format, now in `src/shared/todo-md.ts`. New main->renderer event `agent:changed` (validated, no content) refreshes the To-dos and Draw panels.

**Missions.** `missionWorkers(plan)`: 2 workers when routing is on and every step owns paths (checkPlan already rejects overlapping concurrent steps), else 1; worktree creation is serialized. Residual risk: the Orbyte MCP tools (boards, to-dos) act on the primary checkout, not the worker's worktree.

**Real-CLI checks (claude 2.1.325, agy 1.5.26), sub-agents, Antigravity tools, parallel missions.**
- Sub-agents: a real act-mode turn called the `Agent` tool without a prompt; the sub-agent's own PowerShell call went through `mcp__orbyte-preview__approve` (Orbyte's dialog). Propose mode (non-lean): the sub-agent used Glob (read-only). Lean chat: `--tools Read,Glob,Grep` leaves no Agent tool (the model said so). No change needed.
- Antigravity has MCP, but print mode has no per-run flag: servers come only from the global `~/.gemini/config/mcp_config.json`, a plugin's `mcp_config.json` (both persistent; they would store the loopback server's bearer token) or `agy acp` sessions (client-provided servers; a different protocol, not adopted here). So Orbyte's tools are not attached to agy. Instead (`src/main/agent/tool-hint.ts`) to-do and board requests on agy get file instructions (TODO.md checklist; `drawings/<name>.excalidraw` with the Excalidraw format) so the change arrives as an approved patch, plus the fixed note "Board and to-do tools work with Claude Code…" on the first reply. Approved patches to TODO.md / `drawings/*.excalidraw` in the project (not a mission worktree) now also send `agent:changed`. Real runs: to-do appended to TODO.md; 3-box board (3 rectangles, 2 arrows) created.
- Missions: a real routed mission ran both steps at once (Claude Code + Antigravity), each in its own worktree. Merging the second step failed: `git merge --no-commit` refuses while the first merge is uncommitted, and the follow-up `merge --abort` silently undid the first merge. `mergeIntoPrimary` now takes the step's files directly when the checkout has not changed them since the step's base (the three-way result), leaving no merge in progress; files the checkout also changed still use a real merge, refused with "dirty" while another merge is uncommitted. E2E builds now let `missionWorkers` decide unless ORBYTE_MISSION_CONCURRENCY is set.
- Agent onboarding: new main-only `src/main/tool-status.ts` checks `claude`/`agy` presence, version and sign-in with fixed argv (`claude auth status` JSON `loggedIn`; agy has no status command, so `agy usage --json` exit code) and never returns the account e-mail. IPC `app:toolStatus` and `app:openDocs` (fixed official URLs only). Orbyte shows the official install commands (verified against code.claude.com/docs/en/setup and antigravity.google/docs/cli) but never runs installers. The first-run tour opens only outside isolated test runs (`AppInfo.testRun`).
- Skills toggles: Claude Code 2.1.325 reads `enabledPlugins` (whole plugin) and `skillOverrides` ("off" hides a skill; plugin skills keyed `plugin:skill`) from ~/.claude/settings.json. IPC `skills:toggles` / `skills:setToggles`; the main process asks a native confirm, writes `settings.json.orbyte-backup` first, writes via temp+rename and refuses invalid JSON.
- Chat forks are linked in the renderer only (localStorage `orbyte:chat-forks`, fallback on the "Fork of <title>" title); no database change.
- Draw is called Board in the UI (ids, `drawings/` and stored values unchanged); the Chat layout is called Agent (stored value stays `chat`). In the Agent layout no action switches layouts: Source control is the Git tab of Changes & Git, the terminal opens under the editor in the Code pane, and file opens show the Code pane.

## 2026-12-09 - Code tab follows the agent, project colours, git identity check, cookie encryption

- **open_file tool.** The loopback MCP server gains `open_file` (path, optional startLine/endLine/label; pre-allowed like `highlight_code`, read-only). Claude Code's prompt tells it to call it when an answer points at code. Antigravity print mode has no per-run MCP, so its prompt (only for code-location questions, `CODE_LOCATE_REQUEST`) asks for `[[open:path#Lx-y]]` lines; `agent-cli.ts` strips them from the reply (max 3 acted on) and main runs the same `openFileForAgent` (`src/main/agent/open-file.ts`). Both paths: zod `OpenFileArgs` (RelPath: no absolute, no `..`), then a workspace-policy read (inside the folder, text, size cap), then a validated `editor:highlight` event (new optional `open` flag for "open only"). Markers are only acted on for runs in the project's own folder, not mission worktrees. Highlight requests on Antigravity no longer get the "use Claude Code" note.
- **Code tab auto-opens (Agent layout only).** `showEditorAuto(projectId)` dispatches the go-pane event with `auto`; only the on-screen project's App reacts, shows its Code side tab and keeps focus in the chat. The IDE layout ignores it (its editor is already the main area). Triggers: agent highlights/open_file, IDE-bridge `openDiff` reviews, and any agent edit followed into the editor.
- **Changed-line marks persist for agent edits.** `live` gains `sticky`: approved patches, files changing during a run, and IDE-bridge edits the user accepted (tracked by `expectChange` for 60 s, since Claude Code writes those itself) stay marked until the user types in that file (non-flush Monaco change) or clicks Dismiss. Other outside changes still fade after 12 s.
- **Project colours in the IDE layout.** The per-folder colour store moved from ChatTree into `project-colors.ts` (palette-only values, localStorage `orbyte:project-colors`, same key as before so existing colours carry over). Project tabs show it as the dot and a bottom stripe; right-click a tab to pick one. A project without its own colour shows its sidebar group's colour.
- **git identity check.** `app:toolStatus` also runs `git config --get user.name` / `user.email` (fixed argv, read-only, no network) and returns only true/false/null, never the values. The Welcome git row shows the copyable `git config --global ...` fix commands. Orbyte runs none of them.
- **Browser cookies at rest.** Checked the installed Electron 45.1.0 binary's fuse wire (`@electron/fuses` `getCurrentFuseWire`): `EnableCookieEncryption` is off, and the build config did not turn it on. So the `persist:orbyte-browser*` partitions kept cookie values in plaintext SQLite. Packaged builds now set `electronFuses.enableCookieEncryption: true` (electron-builder 26.18 option), so Chromium encrypts cookies with os_crypt (DPAPI-protected key on Windows). This is one-way: turning the fuse off later makes the cookie store unreadable. Dev and E2E runs use the unfused `node_modules` binary and stay unencrypted. Orbyte's own credentials (provider keys, Notion and GitHub tokens) already go through `safeStorage` in the secrets service. The user's real Chrome profile is not touched.

## 2026-12-09 - Real-CLI check of open_file, packaged cookie encryption, two new E2E specs

- **MCP tools are annotated `readOnlyHint`.** A real chat turn on claude 2.1.325 (haiku) called `open_file`, but the CLI refused it: its session transcript showed "Cannot call mcp__orbyte-preview__open_file while in plan mode." Chat turns run with `--permission-mode plan`, and plan mode only runs MCP tools that declare themselves read-only, even when `--allowedTools` names them. `tools/list` now adds `annotations: { readOnlyHint: true }` to the tools that change nothing (`READ_ONLY_TOOLS` in `preview-mcp.ts`: preview reads, `browser_read_page`, `list_boards`, `read_board`, `open_file`, `highlight_code`, `clear_highlights`, `todo_list`). Write tools (`preview_click`/`preview_type`, `add_note`, `draw_flow`, `todo_add`, `todo_complete`) are left unmarked, so plan-mode chat turns still cannot run them. After the fix, the same question produced `open_file {path: src/ProjectTabs.tsx, startLine: 4, endLine: 20}` and main sent `editor:highlight`. Antigravity (agy 1.5.26) already emitted `[[open:...]]` markers, and main turned them into two `editor:highlight` events. Script: `tests/e2e/real-open-file.manual.ts`.
- **Coloured active tab keeps its stripe.** The Drift and Bento designs underline the active project tab with the accent colour, and that rule outranked the project-colour stripe, so the stripe never showed on the active tab. When a tab has a colour, the colour stripe now wins (`app.css`). The new E2E spec caught this.
- **Packaged build verified.** `electron-builder --dir` produced `release/win-unpacked`. `@electron/fuses read` reports `EnableCookieEncryption is Enabled`. Launched with an isolated `--user-data-dir`, the built-in browser stored a 127.0.0.1 cookie with an empty `value` and a `v10`-prefixed `encrypted_value`, and the plaintext is not in the Cookies file.
- **E2E:** `project-color.spec.ts` (right-click colour, dot and stripe, persists across reload, "No colour") and `ide-follow.spec.ts` (a fake Claude Code client uses the lock-file token, sends `openDiff`, gets Accept → `FILE_SAVED`, writes the file → the Agent layout brings the Code tab forward with 2 marked lines → Dismiss clears them).
