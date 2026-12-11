# Security: Threat Model and Gate C Red Team

Derived from blueprint §3, §5–§8, §11–§12. This is not a claim of zero risk. Every critical or high finding below has a mitigation tied to a named test, or an explicitly accepted residual risk.

## 1. Assets
1. User source code and the primary Git checkout.
2. Provider credentials (HF tokens, API keys), plus CLI auth that external CLIs hold.
3. The user's provider quota and money.
4. The local machine (process execution, network, files outside the workspace).
5. Integrity of approvals and of the Flight Recorder.

## 2. Trust boundaries
| Trusted | Untrusted |
|---|---|
| Main-process code, signed app bundle, policy config the user sets in the UI | Renderer, model output, prompts, repo files, skills, MCP metadata, terminal output, preview content, imported settings, Gradio/Space responses, external CLI output |

The renderer counts as untrusted because a renderer compromise (XSS through markdown or model output) must not reach privileged operations.

## 3. Adversaries
- **A1 Prompt injection:** malicious repo content, web content or a skill steers the model.
- **A2 Malicious or compromised model / Space:** returns hostile tool calls or payloads.
- **A3 Renderer XSS:** script injected through rendered model output or file content.
- **A4 Local same-user malware:** out of scope for prevention; disclosed instead.
- **A5 Supply chain:** a malicious npm package or GitHub skill archive.

## 4. Red-team pass 1 (attack)
Severity scale: C = critical, H = high, M = medium, L = low.

| # | Attack | Sev | Mitigation (owning phase) | Test |
|---|---|---|---|---|
| R1 | Path traversal `../` or an absolute path in a tool argument writes outside the workspace | C | Canonicalize with `path.resolve` plus `fs.realpath` on the nearest existing ancestor; compare case-insensitively on Windows; reject UNC, `\\?\` and device paths, ADS (`file.txt:stream`), and reserved names (CON, NUL…) (P2) | `tests/security/path-*.test.ts` with a fixture matrix |
| R2 | Symlink, junction or TOCTOU swap between check and write | C | Re-run realpath right before the write; write to a temp file in the same dir, then rename; refuse to write through reparse points in v1; compare the hash immediately before rename (P2/P4) | Race test that swaps the target for a junction mid-operation |
| R3 | Text-only tool envelope smuggling: multiple or nested envelopes, an envelope inside a code fence, oversized JSON, unicode lookalike tags | H | Exactly one envelope, outside fences, below a byte cap, strict JSON, Zod `.strict()`; tag match is exact ASCII; reject on any ambiguity; parsing never authorizes (P4) | Parser fuzz corpus plus property tests |
| R4 | Prompt injection gets a destructive command approved by wrapping it in a benign-looking diff | H | Diff approval covers only that diff. Commands have their own approval showing the exact argv, cwd and risk class (P4) | Test: approve a diff, then attempt a command → still blocked |
| R5 | Command injection through shell metacharacters | C | `shell:false` with an argv array; known executables resolved to absolute paths; PowerShell runs only as an explicit user terminal or as a classified command with `-NoProfile -NonInteractive` (P2/P4) | Injection corpus (`;`, `&`, `\|`, backtick, `$()`) |
| R6 | Runaway or orphaned processes (fork bomb, dev server left behind) | H | Job-object style tracking via PID tree; `taskkill /T /F` and then verify the PIDs are gone; timeouts; output caps; cleanup on app quit and crash recovery (P2) | Spawn a grandchild, kill, assert no survivors |
| R7 | Renderer XSS reaches privileged IPC | C | Sandbox plus context isolation; narrow preload; Zod validation; sender-origin check; markdown rendered without raw HTML; strict CSP (P1) | IPC fuzz; renderer has no `require`/`process`; CSP violation test |
| R8 | Secret leakage into prompts, logs, recorder or UI | H | Redactor (known token patterns plus registered secret values) runs before prompt build, log, persist and display; `.env*`/key files excluded from context (P1 redactor core, P4 full) | Seeded-secret test across all sinks |
| R9 | Worktree mistaken for a sandbox; external CLI writes outside it or uses the network | H | UI and docs disclose it; external CLI runs need explicit consent; only documented permission/sandbox flags; never `--dangerously-skip-permissions` (P7) | Fake CLI that writes an absolute path → flagged in the post-run audit diff of known paths |
| R10 | Preview page attacks loopback services or the app | H | Separate partition; no preload; deny permissions, popups and downloads; navigation allowlist to the supervised origin; verify the port belongs to the spawned PID (P6) | Preview fixture that tries `window.open`, fetches another port, file:// (the user-directed Browser tab is the documented exception: see CHANGELOG-DECISIONS 2026-12-03; `tests/e2e/browser-tab.spec.ts`) |
| R11 | Quota drain: retry storms, autonomous loops calling paid or ZeroGPU endpoints | H | Bounded retries with jitter, per-task budgets (calls/time/tokens), stop on quota errors, show ZeroGPU disclosure (P3/P5) | Mock Gradio that returns a queue-full/quota error → no retry storm |
| R12 | Malicious skill archive: traversal, symlink, zip bomb, submodule | H | Static inspection only; size and entry caps; reject links and `..`; pin to SHA; install disabled (P8) | Malicious archive corpus |
| R13 | Patch applied over a concurrent user edit | H | Hash revalidation; abort on mismatch; no silent overwrite (P4) | Edit the file between diff and apply → abort |
| R14 | Malicious npm dependency install script | M | npm allow-scripts allowlist (electron only); exact pins; lockfile committed; dependencies added only with documented rationale | CI fails if the lockfile changes without a listed reason |
| R15 | safeStorage ciphertext stolen and decrypted by same-user malware | M | Accepted residual risk (A4). Disclosed in the UI. Credential Manager adapter deferred | — |
| R16 | DB corruption or crash during migration loses state | M | Backup before migration; transactional migrations; read-only safe mode (P1) | Corrupt-DB fixture and failing-migration test |
| R17 | Windows EBUSY/EPERM file locks cause hangs or partial writes | M | Bounded retries (max 5, backoff, logged); atomic rename (P2) | Locked-file fixture |
| R18 | CDP debugger left attached, or the preview kept privileged after a crash | M | Detach on view close and on renderer crash; handle the `detach` event (P6) | Crash the preview and assert it detached |

## 5. Red-team pass 2 (re-check the mitigations themselves)
| # | Weakness found in a pass-1 mitigation | Resolution |
|---|---|---|
| P2-1 | R1: `realpath` fails on a path that doesn't exist yet (new file) and could fall back to an unresolved path | Resolve the **nearest existing ancestor**, then append the remaining segments, then reject if any segment is `.`, `..`, empty, or contains `:` |
| P2-2 | R1: Windows case-insensitivity and 8.3 short names (`PROGRA~1`) bypass the prefix compare | Compare `realpath.native` output, which expands short names, lowercased, with a trailing-separator-aware prefix check (`C:\ws\` vs `C:\ws2\`) |
| P2-3 | R2: write through a temp file plus rename could have a junction swapped onto the parent dir | Re-check that the parent's realpath equals the expected value immediately before rename. Accept a residual microsecond race against a hostile same-user process (A4 out of scope) |
| P2-4 | R7: the sender-origin check fails open in dev mode because the origin is `http://localhost:5173` | The allowed origin is computed once at startup from the build mode. In production builds `app://orbyte` is the **only** allowed origin, enforced by test against the packaged config |
| P2-5 | R3: "stop generation early once an envelope closes" assumes cancellation works | Stop early only when the provider capability `supportsCancellation === "supported"` with evidence; otherwise parse after completion (blueprint §5) |
| P2-6 | R6: `taskkill /T` misses processes that re-parent or detach (e.g. `start /b`, a daemon) | Snapshot descendants periodically while running, kill by snapshot plus tree, then verify. Accept residual risk for deliberately detached daemons; show a warning listing surviving PIDs |
| P2-7 | R8: the redactor only catches known patterns; a novel key format leaks | Also redact exact values of every registered secret (values ≥8 chars, held in main-process memory only, never persisted or sent to the renderer; matched by exact substring, longest first). Plaintext in main memory is accepted: main already decrypts the secret to use it, and a same-user attacker who can read process memory is out of scope (A4). Secrets are registered on store and reveal; registering at startup is a later-phase item. Show unredacted content only after explicit reveal. Residual risk accepted for unregistered, unknown-format secrets |
| P2-8 | R10: loopback port ownership is checked once, then the server dies and another process takes the port | Re-verify the PID↔port mapping on each preview navigation/reload, and close the view when the supervised process exits |
| P2-9 | R11: the budget counts calls but not wall-clock time on ZeroGPU queues | Budgets cover calls, wall time and GPU-seconds where the Space reports them; otherwise "unknown" is shown, never 0 |
| P2-10 | R9: the post-run audit can't see writes outside known paths | Disclosed as **not detectable** in v1. Consent text says so. OS-level sandbox for external CLIs is a deferred decision (IMPLEMENTATION_PLAN §4) |
| P2-11 | R14: allow-scripts protects installs, but `npx`/scripts inside `package.json` still run code | Orbyte's own scripts are reviewed in PRs. Orbyte never runs a **user project's** scripts without the R4/R5 command approval |
| P2-12 | General: the approval UI itself can be spoofed by renderer-rendered model text that looks like an approval dialog | Approval prompts are rendered from main-process data in a dedicated component with a fixed position and style, never from model markdown. Test: model output containing fake approval HTML renders inert |

## 6. Disposition summary
- **Critical (R1, R2, R5, R7):** mitigated by design, each with a named test in its phase. **R7 is owned by Phase 1.**
- **High (R3, R4, R6, R8–R13):** mitigated with tests in their phases. The residual parts in P2-3, P2-6, P2-7 and P2-10 are **accepted and disclosed**.
- **Medium (R14–R18):** mitigated or accepted as listed.
- Mitigations stay "designed, untested" until their phase's test passes. A test that hasn't run is never reported as passed.

## 7. Accepted residual risks (user-visible disclosures)
1. Same-user malware can decrypt safeStorage secrets and race filesystem operations.
2. Git worktrees isolate changes only. External CLIs can still touch absolute paths, the network and credentials.
3. Deliberately detached processes may survive cleanup (see 10). Orbyte reports survivors it can see.
4. Secrets in unknown formats that aren't stored in Orbyte may escape redaction. Stored ones are registered at startup.
5. Provider-side cancellation and quota behaviour are only as reliable as the provider; shown as `unknown` until verified.
6. **(Phase 2, fixed)** ~~The editor can write under `.git/`.~~ `fs-policy.ts` now refuses every write under any `.git` path segment (tests in `tests/security/path-policy.test.ts`). Reads stay allowed. The terminal can still edit `.git/config`, like any shell.
7. **(Phase 2, tried, not fixable today)** The production CSP allows inline styles. Re-tested with `style-src 'self'`: Monaco 0.57 injects `<style>` elements and the editor test failed with ~12 distinct CSP violations whose hashes depend on theme and runtime state, and Monaco has no nonce option. Inline script is still blocked; React `style` props use CSSOM and are not affected.
8. **(Phase 2, reduced)** Terminal redaction holds back a tail of each chunk for up to 30 ms, so a secret split across two PTY chunks is joined and redacted. After 30 ms the hold releases everything except a trailing prefix (>=4 chars) of a *registered* secret, which waits for more output or process exit, so registered secrets split across any gap are redacted (unit + pty tests with a 250 ms gap). Residual: an unregistered, pattern-matched token whose halves arrive >30 ms apart can still pass per chunk.
9. **(Phase 2, fixed on Windows)** A save still replaces the file by rename, but if the target has any explicit ACE, its DACL is copied onto the temp file first (icacls to detect, PowerShell Get-Acl/Set-Acl to copy). If that fails the save is refused. Owner, group and SACL are not copied; ACEs identical to inherited ones may be re-marked inherited (same effective access). Test: explicit Guests ACE survives a save (fails without the fix).
10. **(Phase 2, reduced)** Kill now re-sweeps up to 3 rounds for processes whose stale ParentProcessId points into the killed tree, so most detached children (e.g. `start`) are also killed (integration test). A test now kills a process that spawns detached children every 5 ms and asserts none of the pids it saw survive (3 runs; fails with the sweep disabled). Residual: it is a race, so a process that detaches after the final sweep round could still escape; the test is stable but not a proof.
11. **(Phase 1)** Secrets: the renderer can only *request* a save or delete; a native main-process dialog asks the user (PERMISSION_DENIED if declined). Deleted ciphertext is zeroed (`secure_delete` + WAL checkpoint), and the row is also removed from every pre-migration backup in `backups/` (secure_delete + VACUUM, test-covered). Backups that cannot be opened are skipped; remaining ciphertext is still OS-encrypted.
12. **(Phase 1, reduced)** The dev-server CSP (`npm run dev` only) allows inline script for the Vite React Refresh preamble. It is now applied only to responses from a loopback dev server (a non-loopback `ELECTRON_RENDERER_URL` is ignored), never to `app://`. Production builds never use it.
13. **(Phase 4 provider slice)** Antigravity CLI login mode runs Google's `agy` under the user's own sign-in. Google's terms say this is unsupported on consumer plans and may lead to account suspension; it is off unless the user stores an explicit acknowledgement. Orbyte never reads or copies the CLI's credentials. The CLI is a separate process with the user's full rights: Orbyte withholds permission flags, but it cannot stop the CLI from touching files or the network itself.
14. **(Phase 4 wiring)** The renderer can start a CLI task with only a stored provider id and a prompt. The executable, auth mode and key never cross IPC, and safe mode blocks `tasks:run`. In api-key mode the decrypted key stays in main-process memory for the task's lifetime, and is registered with the redactor. One task runs at a time, and quitting kills every CLI tree first.
