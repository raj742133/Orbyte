# Gate A — Feasibility Report

**Date:** 2026-11-06 · **Scope:** Phase 0, Gate A · **Canonical spec:** [Orbyte_BUILD_BLUEPRINT.md](../Orbyte_BUILD_BLUEPRINT.md)

Every claim here carries an evidence tag:
- **[probe]:** I ran it on this machine.
- **[doc]:** the official documentation says it.
- **[registry]:** the npm registry reports it.
- **[unverified]:** I have not checked it yet.

## 1. Reference environment (named hardware)
| Item | Value | Evidence |
|---|---|---|
| OS | Windows 11 Home Single Language, build 10.0.26200 | probe |
| CPU / RAM | Intel i5-11260H @ 2.60GHz / 7.7 GB | probe |
| Node / npm | 24.18.0 / 11.16.0 | probe |
| Git / gh | 2.55.0.windows.2 / 2.102.0 | probe |
| Native toolchain | VS Build Tools 2026 (18.7), Python 3.14.6 | probe (node-gyp found both) |
| Shells | Windows PowerShell 5.1.26100; `pwsh` not installed | probe |
| Claude Code CLI | 2.1.251 | probe |
| Codex CLI | **not installed** | probe |

7.7 GB RAM is a tight reference machine. Electron, Monaco, the TypeScript worker and a dev server can approach 2–3 GB together. Performance budgets are measured against this machine in Phase 10.

## 2. Selected versions (Gate A candidates; exact pins fixed at Phase 1 install)
**Pin policy:**
- Pin exact versions in `package.json` and commit the lockfile.
- At install time, pick the newest patch that has been public for at least 7 days. Example: Electron 45.2.3 was 2 days old on 2026-11-06.
- Changing a major version later goes through change control ([IMPLEMENTATION_PLAN.md §5](IMPLEMENTATION_PLAN.md)).

| Package | Candidate | Latest seen | Notes |
|---|---|---|---|
| electron | 45.2.x (probed 45.2.2) | 45.2.3 | 45.0.0 released 2026-10-21. The supported line is the latest 3 stable majors (43–45) [doc]. Bundles Node 24.22.2 and Chrome 156 [probe] |
| react / react-dom | 19.3.x | 19.3.1 | |
| typescript | 7.0.x | 7.0.2 (2026-07-08) | Type-check only (`tsc --noEmit`). Vite/Oxc does the transpiling. Fallback is 6.0.3 if a tool needs the TS JS API |
| vite / @vitejs/plugin-react | 8.3.x / 6.2.x | 8.3.6 / 6.2.1 | plugin-react peer is `vite ^8` [registry] |
| electron-vite | 6.0.0 | 6.0.0 | peer `vite ^6‖^7‖^8` [registry]. Rationale in ARCHITECTURE §7 |
| monaco-editor | 0.57.x | 0.57.0 | Phase 2. Load it locally, not from a CDN, so the CSP can stay strict |
| zustand / zod | 5.0.x / 4.6.x | 5.0.16 / 4.6.7 | |
| @xterm/xterm / addon-fit | 6.0.x / 0.11.x | 6.0.0 / 0.11.0 | Phase 2 |
| node-pty | 1.1.0 | 1.1.0 | See §3.2 |
| @gradio/client | 2.7.x | 2.7.2 | Phase 3. Its only runtime dependency is `fetch-event-stream` |
| vitest / @testing-library/react | 5.1.x / 16.3.x | 5.1.0 / 16.3.3 | |
| @playwright/test | 1.65.x | 1.65.0 | Electron support is **experimental** and needs Electron v21+ [doc] |
| electron-builder | 26.x | 26.18.0 | Phase 10 (NSIS) |
| SQLite | `node:sqlite` (built in) | — | See §3.1. No `better-sqlite3` |

## 3. Probe results (scratch directory, outside the repo)
### 3.1 Persistence: `node:sqlite` works under Electron 45 [probe]
I ran `ELECTRON_RUN_AS_NODE=1 electron.exe -e …` against `DatabaseSync(':memory:')`. Create, insert and select all succeeded, and it reported `sqlite_version()` = **3.53.4**.
- Node docs mark the module as "Stability 1.2 – Release candidate". It has not needed a flag since v22.13 [doc].
- **Decision:** use `node:sqlite`. This removes a native module, an ABI rebuild step and an install script.
- **Residual risk:** the API could still change. Access goes through `src/main/persistence/db.ts`, so a switch to `better-sqlite3` stays local to that file.
- **Not yet verified [unverified]:** running it inside the real main process rather than run-as-node. That is a Phase 1 test.

### 3.2 Terminal: node-pty 1.1.0 [probe]
- `npm i node-pty` printed `allow-scripts` warnings: npm 11.16 **does not run install scripts by default**. Even so, the package ships N-API `prebuilds/win32-x64/pty.node`.
- Under Electron 45 the prebuild loaded with no rebuild. ConPTY spawned `powershell.exe`, the output marker came through, and `exitCode: 3` was reported correctly.
- `electron-rebuild` / `node-gyp configure` **fails**. winpty's `GetCommitHash.bat` is "not recognized" when called from `cmd /c`.
- **Decision:** rely on the N-API prebuild and use ConPTY only (`useConpty: true`; Windows 10 1809+ is required, and Windows 11 qualifies). Exclude node-pty from `electron-rebuild` and from `npmRebuild` in electron-builder.
- **Residual risk:** a future node-pty release might drop win32-x64 prebuilds. Pin the exact version, and add a CI check that loads the `.node` file from the packaged app (Phase 10).

### 3.3 Electron binary and npm install scripts [probe]
Electron's `postinstall` (the binary download) was blocked by npm's allow-scripts default. I ran `node node_modules/electron/install.js` by hand to get the binary.
- **Decision:** the project `package.json` approves install scripts explicitly, through npm's allow-scripts configuration, for `electron` (and `esbuild`/rolldown if they ask). Every other package's scripts stay blocked.
- This also serves as a supply-chain control.

### 3.4 Not probed yet
- WebContentsView, the CDP debugger and `safeStorage` need a ready `app`, which means real main-process code. They are probed as Phase 1 tests (safeStorage) and Phase 6 tests (preview). Tagged [unverified] until then.

## 4. Official-documentation findings
| Topic | Finding | Evidence | Consequence |
|---|---|---|---|
| safeStorage | Sync API (`isEncryptionAvailable`/`encryptString`/`decryptString`) is **deprecated and will be removed in Electron 46**. An async API replaces it | doc (quoted) | Use only the async API. Confirm exact names against the docs at Phase 1 implementation time [unverified names]. DPAPI backing on Windows is in the blueprint but not re-verified verbatim [unverified] |
| Playwright `_electron` | "experimental support"; Electron v21+ | doc (quoted) | E2E smoke tests only. Mark the harness experimental, and keep vitest for logic tests |
| Gradio JS client | `hf_token` must start with `hf_`; `submit()` returns an async iterator **with a `cancel` method** | doc (quoted) | Cancellation exists at the client level. Whether the server-side job actually stops is **unknown** until tested per Space (Phase 3) |
| Gradio status events / `view_api` | Not captured | — | [unverified] Re-read in Phase 3 |
| ZeroGPU quotas | Unauthenticated 2 min, free 5 min, PRO 40 min (priority low/medium/highest) | doc (quoted) | Authenticated calls use the **user's** quota. Show the disclosure in the UI. How identity is passed (header/token) is [unverified] |
| Codex CLI | `codex exec` is the non-interactive mode. Progress goes to stderr and the final message to stdout | doc (quoted) | `--sandbox read-only/workspace-write/danger-full-access`, `--json` JSONL events, and `--output-schema` are reported but **not verbatim**. Windows-native support is [unverified]. Codex is not installed. Deferred to Phase 7 |
| Claude Code CLI 2.1.251 | `--help` lists `-p/--print`, `--model`, `--effort`, `--permission-mode`, `--output-format` (incl. `stream-json`), `--input-format`, `--allowedTools`, `--disallowedTools`, `--add-dir`, `--settings`, `--dangerously-skip-permissions` | probe | Orbyte uses only these documented flags. `--dangerously-skip-permissions` is **never** passed. The compatibility matrix is re-checked at Phase 7 with the version installed then |
| Electron support window | Latest 3 stable majors | doc (quoted) | Electron 45 is supported now. Plan to upgrade major versions roughly every 8 weeks; that's maintenance cost |

## 5. Performance targets (provisional)
| Metric | Target | Status |
|---|---|---|
| Cold start to interactive workbench | < 6 s | unmeasured |
| Warm start | < 3 s | unmeasured |
| p95 UI interaction | < 100 ms | unmeasured |
| Idle memory (shell + empty workspace) | < 400 MB (proposed) | unmeasured |

All of these are **targets**, not results. Phase 1 adds a startup timing mark, and Phase 10 measures on the reference machine above.

## 6. Gate A verdict
**Feasible** with the stack in the blueprint, adjusted as follows:
1. `node:sqlite` replaces a native SQLite driver.
2. node-pty uses its prebuild and ConPTY; it is never rebuilt.
3. npm install scripts need an explicit allowlist.
4. Only the async safeStorage API is used.
5. Playwright Electron is experimental and used for smoke tests only.

The remaining unknowns are in [IMPLEMENTATION_PLAN.md §4](IMPLEMENTATION_PLAN.md). None of them blocks Phase 1.
