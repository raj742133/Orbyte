# Orbyte IDE

> A Windows-first AI coding workspace with user-owned model choice, governed agent execution, GitHub skills, and isolated live preview.

**Status:** Under active development. The specification leads; a feature counts as complete only after its acceptance gate passes. See `docs/IMPLEMENTATION_PLAN.md` §6 for what has a recorded gate and what does not.

## Vision and principles
Orbyte combines a focused desktop coding environment with a trusted agent runtime. The default workbench is Explorer, Monaco Editor, AI Assistant, Terminal, and Live Preview; advanced systems open on demand.

- Models propose; trusted main-process services authorize and execute.
- Users own provider credentials, endpoints, and quota. Never hard-code creator credentials or Spaces.
- Approval-first by default; autonomous runs are bounded by time, iterations, tool calls, and resource limits.
- Prompts, repository files, skills, model output, terminal output, and web content are untrusted.
- Provider capabilities and pricing are `unknown` until verified.
- Keep the UI lightweight, accessible, geometric, and measured.

## Canonical stack
| Area | Decision |
|---|---|
| Desktop | Tauri 2 (Rust, WebView2), Windows-first; the backend is the Cargo workspace in `rust/` |
| UI | React + TypeScript + Vite |
| Editor | Monaco |
| Styling | Native CSS, semantic custom properties |
| State / validation | Zustand / Zod |
| Terminal | xterm.js + portable-pty; PowerShell default |
| Persistence | SQLite (rusqlite, bundled) |
| Secrets | Windows DPAPI (CryptProtectData) for OS-backed encryption; Credential Manager requires a separate integration |
| Preview | Child WebView2 views, isolated InPrivate profile, no app bridge |
| Tests / packaging | Vitest, RTL, `cargo test`, Playwright (driving the Tauri app through `tests/e2e-tauri/patch.cjs`), NSIS (`rust/installer`) |

Shell baseline: the UI has no Node or filesystem access, strict CSP, a narrow typed `window.orbyte` bridge (`rust/app/src/shim.rs`) to one IPC command that checks the webview and origin, and schema validation at IPC boundaries (Zod in the UI, serde in Rust). The Electron build was retired; its history is on `main` before the Rust port. No Tailwind, Radix, Framer Motion, glassmorphism, gradients, or neon glow.

## Build and run
Needs Node 24, Rust (stable, MSVC) and the WebView2 runtime. Run `npm ci`, then once `bash rust/scripts/sherpa-libs.sh` (speech DLLs from `node_modules`).
- `npm run dev`: the app with the UI on the Vite dev server (hot reload).
- `npm run build`, then `cargo build -p orbyte` in `rust/`: the debug app, `rust/target/debug/orbyte.exe`.
- `npm test` (UI unit tests), `npm run test:rust`, `npm run test:e2e` (builds, then the UI tests against the app).
- `npm run dist`: the release app and the installer, `rust/target/Orbyte-<version>-setup.exe` (unsigned).

## Four flagship systems
1. **Orbyte Model Router** — capability-aware selection, manual override, explainable decisions, and governed fallback.
2. **Agent Flight Recorder** — redacted timeline of route decisions, tool calls, approvals, diffs, commands, diagnostics, checkpoints, and recovery.
3. **Orbyte Proof Mode** — verification profiles with evidence-backed `passed`, `failed`, `skipped`, and `unverified` states.
4. **Orbyte Mission Control** — bounded DAG coordination; multi-agent execution follows proven single-agent reliability.

Lifecycle: **Route → Execute/Coordinate → Record → Verify.** Flight Recorder spans the lifecycle.

## Provider strategy
**Hugging Face:** distinguish standard Gradio Spaces, ZeroGPU Spaces, and custom APIs hosted on HF. Discover actual schemas; never assume `/predict`, OpenAI compatibility, streaming, native tools, or cancellation. Display queue, cold-start, auth, quota, and errors accurately. ZeroGPU usage may consume the authenticated user's account quota.

**Text-only models:** a constrained `<orbyte_tool_call>` envelope is a proposal, not authorization. Parse strictly, validate with Zod, canonicalize paths, apply resource/risk policy, and require approval where configured. Early stop is allowed only when the transport supports reliable cancellation.

**Claude Code / Codex:** integrate only through documented interfaces. Their agent loops may be provider-managed; configure model/effort only when the installed CLI exposes those controls. Do not claim Orbyte routes every internal call. Use `shell: false`, environment allowlists, timeouts, output caps, cancellation, and process-tree cleanup.

**Generic API:** optional OpenAI-compatible adapter with separate billing and data-handling disclosures.

## Safety-critical implementation rules
- Canonicalize paths, enforce workspace boundaries, resolve symlinks, and re-check before writes.
- Exclude `.env*`, credentials, keys, binaries, dependencies, and generated folders from context by default.
- Use provider tokenizers where available. Otherwise estimate conservatively with safety margin, compaction, and overflow reporting. Byte ratios are heuristics, not token counts.
- Apply patches only after hash revalidation; abort on concurrent edits; preserve line endings; write atomically.
- A Git worktree isolates changes from the primary checkout; it is **not** an OS security sandbox.
- Approval of a diff authorizes only that diff—not commands, network access, credentials, or publishing.
- Secrets use DPAPI (OS-backed encryption); it is not a Windows Credential Manager API and does not protect against malicious same-user processes.

## Skills and preview
GitHub skill discovery is static: never run scripts, package installs, or hooks during inspection. Separate Agent Skills, MCP servers, CLI tools, extensions, and templates. Pin revisions/checksums; install disabled/pending review; load instructions on demand. Skills cannot grant permissions.

Preview uses a supervised loopback server and isolated WebView2 views with no app bridge. Loopback is not inherently trusted: verify process/origin, restrict navigation/popups/local access, manage CDP attach/detach, and clean up processes.

## Roadmap
| Phase | Deliverable |
|---|---|
| 0 | Feasibility, architecture, threat model, dependency plan, two-pass adversarial review, spec lock |
| 1 | Secure Electron shell, shared contracts, persistence, design system |
| 2 | Workspace, Monaco, Git, terminal |
| 3 | Provider registry, Model Router, general Gradio connector and ZeroGPU extension |
| 4 | Single-agent runtime, approval UI, patch engine, Flight Recorder |
| 5 | Bounded autonomous mode and security hardening |
| 6 | Isolated Preview and Proof Mode |
| 7 | Claude Code and Codex adapters |
| 8 | GitHub Skills installer |
| 9 | Mission Control pilot (default concurrency 2) |
| 10 | Performance, soak testing, Windows packaging |

Test the current phase and affected regressions; full suite at milestone/release gates. Do not require tests for future features before they exist. CI is offline/deterministic by default; live provider tests are opt-in. Performance figures remain targets until measured on named hardware.

## Documentation precedence
`README.md` = product summary. `Orbyte_BUILD_BLUEPRINT.md` = canonical engineering specification. `CLAUDE.md` = agent operating rules. `REVISION_2_AUDIT.md` = change record, not a competing specification.
