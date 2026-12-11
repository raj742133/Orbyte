# Gate Evidence Reports: Phases 3-10 and OUC-2..OUC-4

Gate status for each phase: **Evidence compiled; pass decision pending user review.** Nothing here declares a phase passed. This closes the "gate report still owed" row in [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md) §6 only as far as evidence goes; the pass decision is the user's.

Exit gates are quoted from `Orbyte_BUILD_BLUEPRINT.md` §16. Evidence was found by reading the test files and sources named below. **This report did not run any test.** The last full runs, on 2026-12-02 and earlier in this project, were Vitest **955 passed / 4 skipped** and Playwright **63/63**. They are not re-run or re-inspected here. The report does not say which 4 tests were skipped. `ORBYTE_LIVE=1`-gated files, no-Chrome skips and no-symlink-privilege skips all exist in `tests/`.

## Legend
| Mark | Meaning |
|---|---|
| Evidenced by test | A named automated test file exercises the criterion (offline: fakes, temp dirs, real `node:sqlite`) |
| Evidenced by code only | The behaviour is implemented in `src/` but no automated test covers it |
| Manual only | Verified only by a manual script or `*.manual.ts` run, not by `npm test` or CI |
| Not found | No test, code or manual evidence located |

Live-provider paths are otherwise verified only against fake CLIs and fake Gradio clients (TESTING.md Rules). Opt-in `*.live.test.ts` files need `ORBYTE_LIVE=1`. `tests/e2e/real-*.manual.ts` need a real CLI and sign-in. Neither runs in the default suite.

## Phase 3: Provider registry, router, Gradio connector
**Gate:** "Offline schema/auth/queue/quota/timeout/capability tests"
Sources: `src/main/providers/{registry,router,gradio,handlers,clients}.ts`, `src/main/limiter.ts`

| Criterion | Evidence | Mark |
|---|---|---|
| Schema | `tests/integration/providers.test.ts` (strict schema rejects bad targets; secret reference must exist) | Evidenced by test |
| Auth | `tests/unit/gradio.test.ts` (auth failure stops, no retry; token never in an error or result) | Evidenced by test |
| Queue | `tests/unit/gradio.test.ts` (queue-full and cold start retried, bounded by `maxAttempts` and by budget; `backoffMs` jitter bounds) | Evidenced by test |
| Quota | `tests/unit/gradio.test.ts` (quota stops); `tests/unit/router.test.ts` and `providers.test.ts` (ZeroGPU quota notice) | Evidenced by test |
| Timeout | `tests/unit/gradio.test.ts` (hung job times out, best-effort cancel attempted; abort cancels; a rejecting `cancel()` does not escape) | Evidenced by test |
| Capability | `tests/unit/router.test.ts` ("unknown" never satisfies a requirement; manual override cannot cross privacy or billing); `providers.test.ts` (defaults all unknown; corrupt capabilities fall back to unknown) | Evidenced by test |
| Concurrency limiter | `tests/unit/limiter.test.ts` | Evidenced by test |
| Safe mode | `tests/integration/providers.test.ts` (throws `SAFE_MODE`) | Evidenced by test |
| Real `@gradio/client` (`connectGradio`) | `src/main/providers/gradio.ts` implements it; no test calls it | Evidenced by code only |

**Unverified:** real `@gradio/client` behaviour, real error shapes, ZeroGPU quota shape and attribution, server-side cancel of a started job (TESTING.md "Not covered"; IMPLEMENTATION_PLAN §4: all capabilities `unknown`, client `cancel()` best-effort).
**Residual risks:** no live wiring and no IPC channel reaches a Gradio network endpoint (CHANGELOG-DECISIONS). Error classification may drift from real servers.

## Phase 4: Agent runtime, patch engine, Flight Recorder
**Gate:** "No disk change pre-approval; stale patch blocked; redaction and recovery"
Sources: `src/main/agent/{runtime,recorder,tasks,handlers,snapshot}.ts`, `src/main/patch/engine.ts`

| Criterion | Evidence | Mark |
|---|---|---|
| No disk change pre-approval | `tests/integration/patch-engine.test.ts` (prepare and approve change nothing on disk; a rejected patch cannot be applied); `tests/integration/agent-runtime.test.ts` ("no disk change while awaiting approval; applies after approve"; reject leaves the file alone; wrong-task decision refused; cancel while awaiting) | Evidenced by test |
| Stale patch blocked | `patch-engine.test.ts` (user edit survives; apply cannot run twice); `agent-runtime.test.ts` (stale patch blocked) | Evidenced by test |
| Path and content safety | `patch-engine.test.ts` (traversal, binary refused, create refuses to overwrite, CRLF/BOM preserved); `agent-runtime.test.ts` (invalid model output fails the task without touching disk; traversal refusals recorded) | Evidenced by test |
| Redaction | `tests/integration/recorder.test.ts` (secrets redacted before the DB file; oversized payloads capped); `tests/unit/redact.test.ts` | Evidenced by test |
| Recovery | `recorder.test.ts` (`recover()` fails open tasks, expires patches; append-only triggers; export validates against `TaskExport`; `deleteTask`); `tests/integration/migrations.test.ts` | Evidenced by test |
| IPC and safe mode | `tests/unit/ipc-router.test.ts` ("validates approvals:decide and blocks it in safe mode") | Evidenced by test |
| Approval UI | `tests/unit/renderer/assistant-pane.test.tsx`; `tests/e2e/shell.spec.ts` (#1, empty states) | Evidenced by test |
| Provider slice (agy) | `tests/integration/agent-cli.test.ts`, `task-runner.test.ts` (fake `agy`); `tests/e2e/real-agy.manual.ts` | Evidenced by test (fake); real run Manual only |

**Unverified:** a real model driving the runtime; approving a real patch by hand in the earliest slice (TESTING.md "Not covered", since partly superseded by later wiring).
**Residual risks:** SECURITY §7 items on the approval boundary; the recorder redacts by key name and registered value, so unregistered secrets in free text can persist.

## Phase 5: Autonomy, budgets, checkpoints
**Gate:** "Budgets, cancellation, checkpoints, adversarial permission tests"
Sources: `src/main/agent/runtime.ts` (`DEFAULT_AUTONOMY`, `isSensitivePath`), `tasks.ts`, `patch/engine.ts`; rationale in `docs/RATIONALE_PHASE5_AUTONOMY.md`

| Criterion | Evidence | Mark |
|---|---|---|
| Budgets | `tests/integration/autonomy.test.ts` (patch, file and time budgets fall back to approval) | Evidenced by test |
| Cancellation | `autonomy.test.ts` (cancel between patches) | Evidenced by test |
| Checkpoints | `autonomy.test.ts` (undo newest-first; refuses edited files; cannot revert an unapplied patch twice; task-runner undo BUSY/NOT_FOUND); `tests/e2e/claude-ui.spec.ts` ("applied chat offers Undo this run") | Evidenced by test |
| Adversarial permissions | `autonomy.test.ts` (sensitive paths `.git/config`, `.env.local`, `package.json`, `.github/workflows`, `.vscode`, `.npmrc`, `pnpm-lock.yaml` need a click; refuses paths outside the workspace; `ModelTurn` rejects an `autonomous` key; `tasks:run` accepts a boolean only); `tests/unit/ipc-router.test.ts` (`tasks:undo` validated, blocked in safe mode) | Evidenced by test |
| Auto-apply is recorded | `autonomy.test.ts` (auto-approved events; approval-first still waits) | Evidenced by test |

**Unverified:** autonomous runs with a real model.
**Residual risks:** checkpoints are persisted in `task_checkpoints` (migration v8, merged from `claude/phase5-checkpoints-4d3f91` on 2026-12-03), so Undo survives a restart; `tests/integration/checkpoints.test.ts` covers it. Autonomy covers file patches only, not commands. The sensitive-path list is a deny-by-name list.

## Phase 6: Preview and Proof Mode
**Gate:** "Isolation verified; diagnostics captured; evidence states accurate"
Sources: `src/main/{proof,preview,preview-core,preview-mcp}.ts`; rationale in `docs/RATIONALE_PHASE6_PREVIEW_PROOF.md`

| Criterion | Evidence | Mark |
|---|---|---|
| Isolation | `tests/e2e/preview.spec.ts` (isolation, foreign listener, tab behaviour); `tests/unit/preview-core.test.ts` (`isAllowedRequest`, `resolveAddress`, `parseLoopbackOrigin`, port ownership, tab cap) | Evidenced by test |
| Diagnostics captured | `preview.spec.ts` (bounded, untrusted diagnostics; screenshot and DevTools output bounded); `preview-core.test.ts` (bounded and redacted diagnostics) | Evidenced by test |
| Evidence states accurate | `tests/integration/proof.test.ts` (passed/failed with exit codes; missing script is skipped and the verdict incomplete; timeout is unverified; npm missing or unreadable `package.json` is not a pass; shutdown marks unverified) | Evidenced by test |
| Process hygiene | `proof.test.ts` (single-flight `BUSY`, timeout kills the tree, allow-list env, real `npm run`); `preview.spec.ts` (stop frees the port; closing the window stops the dev server; a dying dev server) | Evidenced by test |
| MCP surface | `tests/unit/preview-mcp.test.ts` | Evidenced by test |
| Later live-Chrome extension | `tests/e2e/live-chrome.spec.ts`, `browser-read.spec.ts` (both skip without Chrome/Edge); `tests/unit/live-chrome.test.ts`, `external-browser.test.ts` | Evidenced by test (when Chrome present) |

**Unverified:** diagnostics use `webContents` events, not CDP. The port-ownership check on non-Windows platforms. Proof results are now kept across restarts in `proof_runs` (migration v9, `src/main/proof-history.ts`, channel `proof:history`; test `tests/integration/proof-history.test.ts` on real SQLite). They are stored in their own table, not as Flight Recorder events, because a proof run belongs to a project, not to a chat. The Proof panel now shows the stored history (`tests/unit/renderer/proof-panel.test.tsx`), and closing a project removes its rows (`proofHistory.clear`; the `projects:close` call is not covered by an automated test).
**Residual risks:** SECURITY §7 R10. PID reuse. A server listening beyond loopback is warned, not blocked. Attach-to-loopback does not verify port ownership.

## Phase 7: External CLI adapters
**Gate:** "Verified CLI capabilities; fake CLI, permissions, cancellation, worktree tests"
Sources: `src/main/providers/{claude-code,agent-cli}.ts`, `src/main/process.ts`

| Criterion | Evidence | Mark |
|---|---|---|
| Verified CLI capabilities (Claude Code) | `tests/integration/claude-flags.live.test.ts` ("lists every flag Orbyte passes, never offers the bypass flags"; needs `ORBYTE_LIVE=1`); flags observed in Claude Code 2.1.251 `--help` (IMPLEMENTATION_PLAN §4) | Manual only (opt-in live) |
| Verified CLI capabilities (Antigravity) | Flags came from docs; partial real runs per CHANGELOG-DECISIONS; `tests/e2e/real-agy.manual.ts` | Manual only |
| Verified CLI capabilities (Codex) | No adapter in `src/main/providers/` (only `claude-code.ts`, `agent-cli.ts`); Codex is not installed | Not found |
| Fake CLI | `tests/integration/agent-cli.test.ts` (schema, env per mode, argv without permission flags, errors, output cap); `tests/integration/claude-code.test.ts` (schema, read-only run, session resume, error mapping, missing CLI) | Evidenced by test |
| Permissions | `claude-code.test.ts` (act mode uses the default permission mode with the approval tool, never a bypass; refused without the approval channel; isolated mode has no tools or MCP; sign-in hint redacted); `agent-cli.test.ts` (never `--dangerously-skip-permissions`, `--mode`, `--sandbox`) | Evidenced by test |
| Cancellation and timeout | `claude-code.test.ts`, `agent-cli.test.ts` (cancel, timeout); `tests/integration/process-tree.test.ts` (kill, no survivors) | Evidenced by test |
| Worktree tests | `tests/integration/mission-runner.test.ts`, `mission-pilot.test.ts` (worktrees arrived with Phase 9, not in a Phase 7 test file) | Evidenced by test (via Phase 9) |
| Real CLI end to end | `tests/e2e/real-claude.manual.ts`, `real-agy.manual.ts`, `real-switch.manual.ts`; `tests/integration/zz-act-real.live.test.ts` (`ORBYTE_LIVE=1`) | Manual only |

**Unverified:** Codex adapter entirely (not built; unsupported on native Windows until a compatibility matrix exists, IMPLEMENTATION_PLAN §4). Real-CLI behaviour beyond the manual runs. Claude Code flag matrix after 2.1.251.
**Residual risks:** a CLI upgrade can rename or remove a flag and only the opt-in live test would notice. SECURITY §7: an external CLI is not sandboxed (R9: a worktree isolates changes, not execution).

## Phase 8: Skills and extensions
**Gate:** "Static inspection; pinning; malicious archive/path tests; rollback"
Sources: `src/main/skills/{archive,inspect,installer}.ts`; rationale in `docs/RATIONALE_PHASE8_SKILLS.md`

| Criterion | Evidence | Mark |
|---|---|---|
| Static inspection | `tests/security/skills-archive.test.ts` (scripts, hosts and requested tools reported but not granted; an archive cannot supply its own manifest); `tests/integration/skills.test.ts` (inspect resolves to a commit and writes nothing) | Evidenced by test |
| Pinning | `skills.test.ts` (installs disabled and pinned, with checksums and a manifest; tamper refused; forged manifest ignored; enabling needs confirmation and unmodified files) | Evidenced by test |
| Malicious archive and path | `skills-archive.test.ts` (`safeRelPath`; symlinks, hardlinks, devices rejected; one top-level folder; case-insensitive collisions; decompression bomb; size and count caps; truncated archive; submodule flagged); `skills.test.ts` (refuses a linked skills folder; will not overwrite a folder it did not install) | Evidenced by test |
| Rollback | `skills.test.ts` (update diff; rollback to the disabled prior version; uninstall; decline writes nothing) | Evidenced by test |
| IPC and UI | `tests/e2e/skills.spec.ts` (empty fresh profile, non-GitHub source refused, IPC validation); `tests/unit/ipc-router.test.ts` (safe mode) | Evidenced by test |
| Real GitHub source | `tests/integration/skills-github.live.test.ts` (opt-in, read-only, installs nothing) | Manual only (opt-in live) |

**Unverified:** real GitHub tarball behaviour unless the live test is run. An enabled skill changes no agent behaviour in this phase.
**Residual risks:** SECURITY §7 R12. Skill text is untrusted once an agent loads it. Host and script detection is pattern-based, so a determined author can evade it.

## Phase 9: Mission Control
**Gate:** "Two-worker pilot; conflict/crash handling; no primary-checkout leakage"
Sources: `src/main/mission/{dag,runner,service,worktree}.ts`

| Criterion | Evidence | Mark |
|---|---|---|
| Two-worker pilot | `tests/integration/mission-pilot.test.ts` ("Phase 9 two-worker pilot": separate worktrees, primary checkout unchanged) | Evidenced by test |
| Conflict handling | `mission-pilot.test.ts` (conflict reported, checkout left alone; overlapping owners refused); `tests/integration/mission-merge.test.ts` (refuses on local edits; conflict leaves the checkout as it was; discard); `tests/unit/mission-dag.test.ts` (cycles, overlapping owned paths, caps) | Evidenced by test |
| Crash handling | `mission-pilot.test.ts` (one worker crash does not stop the other); `tests/integration/mission-runner.test.ts` (timeout, retry, recover and cleanup); `mission-merge.test.ts` (recovery after restart) | Evidenced by test |
| No primary-checkout leakage | `mission-runner.test.ts` (worker edits only its worktree; preflight on dirty files; owned-path violation fails the node; cancel leaves no worktree); `mission-merge.test.ts` (merged uncommitted, once) | Evidenced by test |
| Service and UI | `tests/integration/mission-service.test.ts`, `mission-context.test.ts` (OUC-5 pinned context); `tests/e2e/mission-panel.spec.ts` | Evidenced by test |
| Real CLI workers | `tests/e2e/real-mission.manual.ts`, `real-mission-ui.manual.ts`, `real-mission-context.manual.ts` | Manual only |

**Unverified:** a mission with real CLI workers is manual only. Whether the pilot was formally accepted: the only trace is the OUC roadmap note "pilot code exists as of 2026-11-18", and no CHANGELOG-DECISIONS Phase 9 entry was found.
**Residual risks:** SECURITY §7 R9. A worktree is change isolation, not a sandbox, and writes outside the owned paths and the worktree are undetectable. Merge conflicts are reported, not auto-resolved.

## Phase 10: Hardening and packaging
**Gate:** "Measured budgets; 30-minute soak; packaged-app smoke test"
Sources: `package.json` (`pack`, `dist`, `build.win.target: nsis`), `scripts/soak.cjs`; CHANGELOG-DECISIONS "Phase 10". No `tests/` file covers this phase.

| Criterion | Evidence | Mark |
|---|---|---|
| Measured budgets | CHANGELOG-DECISIONS, one machine (i5-11260H, noisy): startup 580 ms dev and 1595 ms packaged vs the 3 s target; idle CPU 0.25-0.6% (max 1.48%) vs 2%; working set 92-251 MB over the soak and 468-474 MB in smoke vs 600 MB | Manual only |
| 30-minute soak | CHANGELOG-DECISIONS: 30-minute soak with 45 terminal cycles and no crash; 60-minute heap-tracking soak, 107 cycles, no crash; driven by `scripts/soak.cjs`, which `npm test` and CI do not run Re-run 2026-12-02: see "Phase 10 re-run" below. | Manual only |
| Packaged-app smoke test | CHANGELOG-DECISIONS: packaged build launched and exercised; installer extracted with 7za and run from a temp folder | Manual only |
| Fuses | Read back from the packaged exe with `@electron/fuses` on 2026-12-03. Before: RunAsNode, NodeOptions env var, `--inspect` args and file-protocol privileges were all ENABLED (Electron defaults). Now `build.electronFuses` in `package.json` disables those four and enables OnlyLoadAppFromAsar and EmbeddedAsarIntegrityValidation; read back after `npm run pack`: all six as set. The hardened exe starts (window ready in 560 ms). EnableCookieEncryption left off (changes stored cookies). | Evidenced by run (manual) |
| Packaged `node-pty` | The unpacked build has `node-pty` under `app.asar.unpacked` (conpty). From the packaged exe a terminal was created, 60 commands echoed and killed (see below). | Evidenced by run (manual) |
| Installer | `npm run dist` builds `release/Orbyte Setup 0.1.0.exe` (230 MB, unsigned). Not installed or uninstalled: that writes registry and shortcut entries and is waiting for the user's go-ahead. | Built, not run |
| p95 interaction latency (<100 ms) | 2026-12-03, packaged exe: terminal write to echoed output round trip over IPC, 60 samples: p50 32 ms, p95 51 ms, max 116 ms. One machine, one interaction type (typing latency); not UI render latency. | Manual only |

**Phase 10 re-run (2026-12-02, same machine, `npm run pack` then `scripts/soak.cjs`):**
- Packaged smoke: exit 0, `smoke ok`, startupMs 1234 (target 3 s).
- Soak: 52 cycles and 52 samples over about 27.8 min (not the full 30 or 60), 4 processes throughout. Working set 476 MB (first fifth), 269 MB (last fifth), peak 490 MB (budget 600 MB). Max CPU 0.52% (budget 2%). Main heap 11 to 18 MB, renderer heap 27 to 28 MB. The script reported `crashed: false`.
- **The soak exited 1 despite `crashed: false`; cause found.** The script's own `app.close()` fired its `close` listener, which set `crashed = true`, so every clean run exited 1. This was a script bug, not an app failure. Fixed in `scripts/soak.cjs` (a `closing` flag). Re-runs after the fix: 1-minute soak exit 0, stderr empty. The earlier 2-minute run reproduced exit 1 with empty stderr. The exit-0 path is verified; that a real mid-run crash still exits 1 was not tested.
- One run on one machine; it says nothing about longer runs.

**Phase 10 fuses and latency (2026-12-03):** Playwright attaches to Electron through the Node inspector, which the new `enableNodeCliInspectArguments: false` fuse disables. So `scripts/soak.cjs` and any Playwright driving of the packaged exe now need a build with that one fuse re-enabled. The latency and packaged-Excalidraw checks were run on a copy of the packaged build with only that fuse flipped back on; the shipped build keeps it off. The soak was not re-run on the hardened build.

**Unverified:**
- The installer was never run through a real install and uninstall (it builds).
- It is unsigned (SmartScreen warns).
- The soak was not re-run after the fuse change.
- A slow-leak trend is not proven.
- The 92 MB vs 470 MB working-set difference is unexplained.
- There is no pre-change baseline.
- Cold <6 s, warm <3 s and p95 <100 ms stay provisional until measured on named hardware (FEASIBILITY §5).

**Residual risks:** numbers come from a single noisy machine and cannot be reproduced by CI. A regression would not be caught automatically.

## OUC-2: Context projection
**Gate** (`docs/universal-context/04_ROADMAP.md`): manual-edit and marker tests pass; block at most 8,000 chars; user text byte-identical; at least one target verified live or the target stays disabled.
Sources: `src/main/context/{projection,service,handlers}.ts`

| Criterion | Evidence | Mark |
|---|---|---|
| Manual-edit and marker tests | `tests/unit/projection.test.ts` (hand-edit conflict E5; forged or duplicate markers S9; CRLF); `tests/integration/context-projection.test.ts` (apply refused after change) | Evidenced by test |
| Block at most 8,000 chars | `projection.test.ts` (8,000-char cap) | Evidenced by test |
| User text byte-identical | `projection.test.ts` (`removeAgentsBlock`, `planAgentsBlock`); `context-projection.test.ts` (CLAUDE.md never created) | Evidenced by test |
| One target verified live, or disabled | `context-projection.test.ts` ("only Claude Code is listed as verified"); `tests/e2e/real-context.manual.ts` | Manual only |
| Panel | `tests/e2e/context-panel.spec.ts` | Evidenced by test |

**Unverified:** Antigravity and Codex projection targets (roadmap K1/K5).

## OUC-3: Assisted updates
**Gate:** "Injection and secret tests pass against hostile drafts; cost shown before the call; automatic drafts spaced, skipped when one is pending, never applied without approval."
Sources: `src/main/context/draft.ts`, `injection.ts`

| Criterion | Evidence | Mark |
|---|---|---|
| Injection against hostile drafts | `tests/integration/context-ouc3.test.ts` (S10: hostile INBOX becomes a pending proposal, never injected; `draftFromReply`); `tests/unit/draft.test.ts`; `tests/integration/context-injection.test.ts` | Evidenced by test |
| Secrets in drafts | Redaction is covered by the shared redactor (`tests/unit/redact.test.ts`); no draft-specific secret test was confirmed here | Evidenced by code only |
| Cost shown before the call | `src/renderer/src/ContextPanel.tsx` ("Draft update with model": `context:draftInfo` note shown in a confirm before any model turn); no test drives the confirm | Evidenced by code only |
| Automatic drafts spaced, skipped when pending | `tests/integration/context-live.test.ts` ("automatic draft gate (OUC-3, Q4 c)": spacing and skips; `carryObserved` ignores forged blocks) | Evidenced by test |
| Never applied without approval | `context-ouc3.test.ts` (proposals stay pending) | Evidenced by test |

**Unverified and flagged:** Q4 was answered (c) automatic on 2026-11-18, a change from the recommendation. (A subagent claimed a decision "D9" disagrees; no D9 exists in the docs, so that claim was dropped.) No real CLI switch has exercised injection (roadmap "Live memory" note).

## OUC-4: Hooks
**Gate:** "Hook failure never blocks the CLI; uninstall restores the prior config exactly."
Sources: `src/main/context/hooks.ts`

| Criterion | Evidence | Mark |
|---|---|---|
| Hook failure never blocks the CLI | `tests/integration/context-hooks.test.ts` (the hook script exits 0; appends to INBOX only when `.orbyte/context` exists) | Evidenced by test |
| Uninstall restores prior config exactly | `context-hooks.test.ts` ("install then uninstall restores the exact prior bytes"; conflict handling; no duplicates) | Evidenced by test |
| Behaviour under each real CLI | `tests/e2e/real-ouc3.manual.ts` is the only live evidence located | Manual only |

**Unverified:** hook behaviour under real CLI versions other than those tried manually. Supporting tests for the OUC set: `tests/integration/context-service.test.ts`, `context-extra.test.ts`, `tests/unit/context-handlers.test.ts`.

## Cross-phase gaps
1. **Phase 7:** the Codex adapter is not built. "Verified CLI capabilities" rests on an opt-in live test plus manual runs.
2. **Phase 10:** budgets, soak and the packaged smoke test are manual only (`scripts/soak.cjs`). No automated test, no CI. Fuses are now set and read back, packaged node-pty works, and terminal p95 is 51 ms (2026-12-03); the installer builds but was never really installed.
3. **Live paths:** Phases 3, 4, 7, 8 and 9 are tested only against fakes. The real `@gradio/client`, ZeroGPU, the real GitHub tarball and real CLI sessions are verified only where an opt-in `*.live.test.ts` or a `real-*.manual.ts` was run.
4. **Phase 5:** checkpoints persist across restart (branch merged 2026-12-03; `task_checkpoints` v8). **Phase 6:** results persist (`proof_runs`, v9) and the Proof panel shows them. **Phase 9:** CHANGELOG-DECISIONS entry added.
5. **OUC-3:** the cost confirm before a manual draft is now tested in the renderer (`tests/unit/renderer/context-draft-confirm.test.tsx`: declining sends no `draftRun`; confirming sends `confirm: true` after the dialog). The main side already rejects a missing `confirm` (`tests/unit/ipc-router.test.ts`). Not tested: a real provider turn. Automatic drafting (Q4 c) is a Settings switch, default on.
6. **Live tests that need no credentials (2026-12-03):** `claude-flags.live.test.ts` and `skills-github.live.test.ts` run with `ORBYTE_LIVE=1`: 2 passed. Not run: `zz-act-real.live.test.ts` and the `real-*.manual.ts` files, which drive a signed-in Claude Code or Antigravity and spend quota. Full run the same day: typecheck clean, vitest 997 passed and 4 skipped, Playwright 66 passed.
7. SECURITY §7 accepted residuals (R9 worktree is not a sandbox, R10 preview, R12 skills, R15) apply across these phases and are not mitigated by any test here. They are accepted risks, so no test can show them gone.

Next step: review the Not found and Manual only rows and decide, per phase, whether to accept, add tests, or run the opt-in live and manual checks.
