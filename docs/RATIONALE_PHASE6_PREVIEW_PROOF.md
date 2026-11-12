# Phase 6 — Preview and Proof Mode: rationale and impact

Rule 15 note. Source of truth stays `Orbyte_BUILD_BLUEPRINT.md` §12 (Live Preview) and §16 (gate: isolation verified, diagnostics captured, evidence states accurate).

## Decision
Two slices. **A: Proof Mode** runs the project's own `lint`, `typecheck`, `test`, `build` scripts on a user click and records honest evidence. **B: Live Preview** supervises the project's `dev` script and shows it in an isolated view with bounded diagnostics.

## Proof Mode (slice A)
- Checks are fixed names mapped to `package.json` scripts of the open folder. The renderer sends only check ids, never a command line.
- Run through `process.run` (absolute executable, `shell:false`, timeout, output cap). Environment is the app's with secret-looking variables removed.
- Each check records script, command, exit code, duration, git revision (plus dirty flag) and a redacted output excerpt.
- States: `passed` = ran, exit 0. `failed` = ran, non-zero. `skipped` = no such script, nothing run. `unverified` = no reliable result (runner missing, timeout, output cap hit, spawn error). The summary verdict is `passed` only when every requested check passed; otherwise `failed` or `incomplete`. Skipped/unverified are always counted, never hidden.
- Write permission: blocked in safe mode. Running scripts is code execution, so it is click-only and never offered to the agent (rule 9).

## Live Preview (slice B)
- The renderer sends only `preview:start`; the main process runs the `dev` script, watches its output for a loopback URL, then verifies the port belongs to the spawned process tree and the origin is `http://127.0.0.1|localhost|[::1]`. Loopback is not treated as trusted (blueprint): only that origin is loaded.
- Isolated `WebContentsView` on its own non-persistent session partition: no preload, no Node, sandbox and context isolation on; navigation outside the verified origin, popups, downloads and permission requests are denied; no IPC reachable.
- Diagnostics (console, uncaught errors, failed loads) come from `webContents` events (CDP is not used), capped in count and size, redacted, and treated as untrusted text.
- Stop and app quit kill the view and the whole process tree.

## Boundaries and residual risks
- A project's scripts are arbitrary code; Orbyte does not sandbox them (a worktree/folder is not a sandbox, rule 8). The click is the consent and is documented in the UI.
- Previewed pages are untrusted; a page on the verified origin can still reach other loopback services the OS allows. Mitigation limited to blocking navigation and permissions.
- Results are returned to the UI and not persisted; Flight Recorder integration is a later step.

## Impact
New IPC channels `proof:run` (write), `preview:start` (write), `preview:stop` (read), `preview:status` (read, polled by the UI). No new dependencies. The page opens in a separate small "Orbyte Preview" window (a `WebContentsView` in its own non-persistent session) so no bounds-sync IPC is needed.

## Hardening pass (pre-Phase 7)
- `closed` on the preview window now only stops the preview when the user closed it; Orbyte's own teardown no longer races the failure state set after a dev-server exit.
- A dev server that exits after the page is open reports "while the preview was open" and closes the window.
- Verified in the built app: closing the window frees the port; a dying dev server reports failed and frees the port; a dev server that cannot bind (foreign listener) fails with no window. Proof also verified against real npm (pass, fail, skipped).
- Still not verified/fixable: non-Windows ownership check, PID reuse between snapshot and kill, a process that detaches itself, a server that listens beyond loopback (warned, not blocked).

## Gap-audit fixes (post-hardening)
- `run()` timeouts now kill the whole process tree (`killTree`) instead of only the direct child; a hung `npm run x` can no longer outlive its timeout holding pipes open.
- Proof runs are single-flight (`BUSY` on overlap). `tasks:run` reserves its slot across the provider-resolution await, so two concurrent starts cannot both pass the busy check; a runtime failure that also fails to record no longer leaves a chat at `running`.
- Preview: `starting` is claimed synchronously (no double spawn during the `package.json` read); a spawn `error` tears down; late failure messages are dropped if the user stopped or restarted meanwhile.
- Not changed (needs a user decision): allow-list environment for CLI adapters / `cleanEnv`, and a first-run confirmation per workspace.
- Still unverified: non-Windows preview; a real `agy` run through the Assistant panel (consumes quota).

## Environment allow-list (user-approved)
`allowListEnv` (src/main/process.ts) replaces the deny-lists in `cleanEnv` (proof/preview) and both CLI adapters. Only runtime/network variables pass (PATH, profile and temp dirs, proxy and CA settings, locale, CI/NODE_ENV/PORT); secret-shaped names are still filtered for project scripts. The Claude adapter also keeps `ANTHROPIC_*` and `CLAUDE_*` (the user's own CLI auth); the Antigravity adapter keeps none, auth mode alone decides the key. The interactive terminal is deliberately unchanged (it is the user's own shell). Risk: a project script or CLI relying on an unlisted variable now fails visibly; add it to the list. A first-run confirmation per workspace is not implemented.

## Open-item fixes (undo, backstop, proof shutdown, cancel message)
- **Undo guard:** `tasks:undo` is single-flight per chat (`BUSY` while another undo runs or the chat is running); a follow-up on a chat being undone is refused. Checkpoints for patches that were skipped (file edited since) are kept so a later undo can retry.
- **spawnStream backstop:** after `stop()`, a 10 s backstop forces `finish()` so a wedged child can never leave a run hanging; `finish()` is guarded by `settled`.
- **Proof at quit:** the proof run has an AbortController; `before-quit` calls `proof.shutdown()`, which kills the check's process tree. An aborted check is reported `unverified`, never `failed` or `passed` (taskkill makes the process exit 1, so abort is detected by the signal, not the exit code).
- **Cancel message:** the Assistant panel says "That task was not running" when `tasks:cancel` returns `cancelled: false`.
- **Still open:** first-run confirmation per workspace (not implemented); a real `agy` run through the panel (uses quota, not run); non-Windows preview unverified.

## First-run confirmation per workspace
The first agent task in a folder, per app launch, shows a native main-process dialog ("Run an agent in this folder?"); declining starts nothing (`VALIDATION`). It is asked once per folder per launch (in memory, not persisted, so a new launch asks again). It does not authorize commands, network or publishing; diff approvals stay separate. E2E skips it only when `ORBYTE_E2E_WORKSPACE` is set in an unpackaged build. Unit-tested (decline blocks, one ask per folder); the real dialog is not exercised by automation.
