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
