<div align="center">

<img src="rust/app/icons/icon.png" alt="Orbyte logo" width="96" height="96" />

# Orbyte IDE

**A Windows-first AI coding workspace where agents propose and you decide.**

Bring your own models and sign-ins. Every edit comes back as a patch you approve, every run is recorded,
and previews run isolated from the app.

![Windows 11](https://img.shields.io/badge/Windows-11-0078D4?logo=windows11&logoColor=white)
![Tauri 2](https://img.shields.io/badge/Tauri-2-24C8DB?logo=tauri&logoColor=white)
![Rust](https://img.shields.io/badge/backend-Rust-B7410E?logo=rust&logoColor=white)
![React 19](https://img.shields.io/badge/UI-React%2019-61DAFB?logo=react&logoColor=black)
![Status](https://img.shields.io/badge/status-active%20development-8A63D2)

[Features](#features) · [Quick start](#quick-start) · [Architecture](#architecture) · [Security model](#security-model) · [Roadmap](#roadmap) · [Docs](#documentation)

<br />

<img src="docs/images/orbyte-code-dark.png" alt="Orbyte in the IDE layout, dark theme: the AI Assistant, a TypeScript file in the editor and the Explorer" width="900" />

</div>

> [!NOTE]
> **Status:** under active development. The specification leads; a feature counts as complete only after its
> acceptance gate passes. See [`docs/IMPLEMENTATION_PLAN.md`](docs/IMPLEMENTATION_PLAN.md) §6 for what has a
> recorded gate and what does not.

## Why Orbyte

Orbyte combines a focused desktop coding environment with a trusted agent runtime. The default workbench is
Explorer, Monaco Editor, AI Assistant, Terminal and Live Preview; advanced systems open on demand.

- **Models propose; trusted backend services authorize and execute.**
- **You own the credentials, endpoints and quota.** Nothing is hard-coded to the creator's accounts or Spaces.
- **Approval-first by default.** Autonomous runs are bounded by time, iterations, tool calls and resource limits.
- **Everything outside the app is untrusted:** prompts, repository files, skills, model output, terminal output and web content.
- **Capabilities and pricing stay `unknown` until verified.**
- **The UI stays lightweight, accessible, geometric and measured.**

## Features

<table>
<tr>
<td width="50%" valign="top">

### 🤖 Agents on your own sign-in
Claude Code and Antigravity run as their own CLIs with their own sign-in; Orbyte never reads it. Every change
comes back as a patch you review hunk by hunk, and approving a diff authorizes only that diff.

</td>
<td width="50%" valign="top">

### 🧭 Missions in worktrees
Multi-step tasks where each step is a recorded agent run in its own Git worktree, apart from your checkout,
with its model, effort and result kept in the Flight Recorder.

</td>
</tr>
<tr>
<td valign="top">

### ✍️ A real editor
Monaco with tabs, Markdown preview and inline completion, an Explorer, a ConPTY terminal (PowerShell by default),
Find in files and a command palette.

</td>
<td valign="top">

### 🌿 Git built in
Diffs, Source Control, a Git graph, and commit messages drafted from your changes. Drafts are only drafts:
nothing is committed for you.

</td>
</tr>
<tr>
<td valign="top">

### 🔍 Isolated Live Preview
Your dev server in a locked-down InPrivate view with no app bridge, docked DevTools, a Browser tab with real
tabs, and Live Chrome for pages that need a full browser.

</td>
<td valign="top">

### 🧠 Project memory and skills
Approved project context that agents receive on every run, and GitHub skills that are inspected statically,
installed disabled and enabled only after review.

</td>
</tr>
<tr>
<td valign="top">

### 🎙️ On-device voice
Dictation and voice commands with Parakeet running locally through sherpa-onnx. No audio leaves the computer.

</td>
<td valign="top">

### 🎨 Boards, notes and your look
Excalidraw boards beside your code, a notepad, several projects open at once, light and dark themes with accent
colours, and an optional see-through window on Windows 11.

</td>
</tr>
</table>

<div align="center">
<img src="docs/images/orbyte-agent-light.png" alt="Orbyte in the Agent layout, light theme: projects and chats, the AI Assistant and a Board side by side" width="900" />
<br />
<sub>The Agent layout: projects and chats, the Assistant, and a Board side by side.</sub>
</div>

### The four flagship systems

| System | What it does |
|---|---|
| **Orbyte Model Router** | Capability-aware selection, manual override, explainable decisions and governed fallback. |
| **Agent Flight Recorder** | A redacted timeline of route decisions, tool calls, approvals, diffs, commands, diagnostics, checkpoints and recovery. |
| **Orbyte Proof Mode** | Verification profiles with evidence-backed `passed`, `failed`, `skipped` and `unverified` states. |
| **Orbyte Mission Control** | Bounded DAG coordination; multi-agent execution follows proven single-agent reliability. |

**Route → Execute/Coordinate → Record → Verify.** The Flight Recorder spans the whole lifecycle.

## Quick start

**You need:** Windows 10 or 11 with the WebView2 runtime, [Node.js 24](https://nodejs.org/),
and [Rust](https://rustup.rs/) (stable, MSVC toolchain).

```powershell
npm ci
bash rust/scripts/sherpa-libs.sh   # once: speech DLLs and import libraries from node_modules
npm run dev                        # the app, with the UI on the Vite dev server (hot reload)
```

| Command | What it does |
|---|---|
| `npm run dev` | Runs the app with hot reload. |
| `npm run build` | Builds the UI into `out/renderer` (the app embeds it). |
| `cargo build -p orbyte` *(in `rust/`)* | Builds the debug app, `rust/target/debug/orbyte.exe`. |
| `npm test` | UI unit tests (Vitest). |
| `npm run test:rust` | Backend tests (`cargo test --workspace`). |
| `npm run test:e2e` | Builds everything, then runs the Playwright UI tests against the real app. |
| `npm run dist` | Release build and installer: `rust/target/Orbyte-<version>-setup.exe` (unsigned for now). |

## Architecture

```mermaid
flowchart LR
  subgraph UI["UI · React + TypeScript (src/renderer)"]
    W[Workbench<br/>Editor · Assistant · Terminal · Boards]
  end
  subgraph App["Tauri 2 app · Rust (rust/app)"]
    B["window.orbyte bridge<br/>one checked IPC command"]
    R[Router<br/>typed, validated channels]
  end
  subgraph Crates["Rust crates (rust/crates)"]
    S[app-services<br/>settings · secrets · projects · updates]
    WS[workspace<br/>files · watcher · terminals]
    G[git<br/>Git · GitHub · Notion]
    AG[agents<br/>CLIs · patches · Flight Recorder · Proof]
    CX[context<br/>memory · skills · missions · commit drafts]
    WEB[web<br/>preview · browser · Live Chrome · IDE bridge]
    T[tools<br/>voice · REST · Docker · ESLint]
  end
  P["Preview and browser views<br/>InPrivate WebView2, no bridge"]
  W -- "window.orbyte.*" --> B --> R
  R --> S & WS & G & AG & CX & WEB & T
  WEB --> P
  AG -. "your own sign-in" .-> CLI[(Claude Code ·<br/>Antigravity CLIs)]
```

| Area | Choice |
|---|---|
| Desktop | Tauri 2 (Rust, WebView2), Windows-first; the backend is the Cargo workspace in [`rust/`](rust/) |
| UI | React + TypeScript + Vite |
| Editor | Monaco |
| Styling | Native CSS with semantic custom properties |
| State / validation | Zustand / Zod in the UI, typed serde requests in Rust |
| Terminal | xterm.js + portable-pty (ConPTY); PowerShell by default |
| Persistence | SQLite (rusqlite, bundled) |
| Secrets | Windows DPAPI (CryptProtectData); Credential Manager would be a separate integration |
| Preview | Child WebView2 views in an isolated InPrivate profile, with no app bridge |
| Voice | sherpa-onnx + Parakeet, on device |
| Tests / packaging | Vitest, React Testing Library, `cargo test`, Playwright against the real app, NSIS ([`rust/installer`](rust/installer)) |

**Shell baseline:** the UI has no Node or filesystem access, runs under a strict CSP, and reaches the backend
only through a narrow typed `window.orbyte` bridge ([`rust/app/src/shim.rs`](rust/app/src/shim.rs)) to one IPC
command that checks the calling webview and its origin. Arguments are validated on both sides of that boundary.
No Tailwind, Radix, Framer Motion, glassmorphism, gradients or neon glow.

<details>
<summary><b>Repository layout</b></summary>

| Path | Contents |
|---|---|
| [`src/renderer`](src/renderer) | The React UI |
| [`src/shared`](src/shared) | IPC channel list, request/response schemas, shared types |
| [`rust/app`](rust/app) | The Tauri app: windows, the bridge, native shell features |
| [`rust/crates`](rust/crates) | Backend crates: core, app-services, workspace, git, agents, context, tools, web |
| [`rust/installer`](rust/installer) | NSIS installer script |
| [`tests`](tests) | Unit tests, Playwright UI tests (`tests/e2e`) and the harness that drives the app (`tests/e2e-tauri`) |
| [`docs`](docs) | Architecture, security, testing, plans and gate reports |

</details>

> [!TIP]
> Orbyte was first built on Electron and is now a Tauri app with a Rust backend. What moved where, and how it was
> tested, is in [`rust/PORT_REPORT.md`](rust/PORT_REPORT.md).

## Security model

Orbyte treats the model as a proposer, never an authority. The rules below are binding for every feature.

- Canonicalize paths, enforce workspace boundaries, resolve symlinks, and re-check before writes.
- Exclude `.env*`, credentials, keys, binaries, dependencies and generated folders from context by default.
- Use provider tokenizers where available; otherwise estimate conservatively with a safety margin, compaction and
  overflow reporting. Byte ratios are heuristics, not token counts.
- Apply patches only after hash revalidation; abort on concurrent edits; preserve line endings; write atomically.
- A Git worktree isolates changes from the primary checkout; it is **not** an OS security sandbox.
- Approval of a diff authorizes only that diff: not commands, network access, credentials or publishing.
- Secrets use DPAPI (OS-backed encryption). It is not a Windows Credential Manager API and does not protect
  against malicious processes running as the same user.

<details>
<summary><b>Skills and preview</b></summary>

GitHub skill discovery is static: no scripts, package installs or hooks run during inspection. Agent Skills, MCP
servers, CLI tools, extensions and templates are kept separate. Revisions and checksums are pinned; skills install
disabled and pending review, load instructions on demand, and can never grant permissions.

Preview uses a supervised loopback server and isolated WebView2 views with no app bridge. Loopback is not
inherently trusted: the process and origin are verified, navigation, pop-ups and local access are restricted,
DevTools attach and detach are managed, and processes are cleaned up.

</details>

<details>
<summary><b>Provider strategy</b></summary>

**Hugging Face:** distinguish standard Gradio Spaces, ZeroGPU Spaces and custom APIs hosted on HF. Discover actual
schemas; never assume `/predict`, OpenAI compatibility, streaming, native tools or cancellation. Display queue,
cold-start, auth, quota and errors accurately. ZeroGPU usage may consume the authenticated user's account quota.

**Text-only models:** a constrained `<orbyte_tool_call>` envelope is a proposal, not authorization. Parse strictly,
validate, canonicalize paths, apply resource and risk policy, and require approval where configured. Early stop is
allowed only when the transport supports reliable cancellation.

**Claude Code / Codex:** integrate only through documented interfaces. Their agent loops may be provider-managed;
configure model and effort only when the installed CLI exposes those controls. Do not claim Orbyte routes every
internal call. Use no shell, environment allowlists, timeouts, output caps, cancellation and process-tree cleanup.

**Generic API:** an optional OpenAI-compatible adapter with separate billing and data-handling disclosures.

</details>

## Roadmap

| Phase | Deliverable |
|:---:|---|
| 0 | Feasibility, architecture, threat model, dependency plan, two-pass adversarial review, spec lock |
| 1 | Secure desktop shell, shared contracts, persistence, design system *(built on Electron, now Tauri/Rust)* |
| 2 | Workspace, Monaco, Git, terminal |
| 3 | Provider registry, Model Router, general Gradio connector and ZeroGPU extension |
| 4 | Single-agent runtime, approval UI, patch engine, Flight Recorder |
| 5 | Bounded autonomous mode and security hardening |
| 6 | Isolated Preview and Proof Mode |
| 7 | Claude Code and Codex adapters |
| 8 | GitHub Skills installer |
| 9 | Mission Control pilot (default concurrency 2) |
| 10 | Performance, soak testing, Windows packaging |

Test the current phase and affected regressions; run the full suite at milestone and release gates. Tests are not
required for features that don't exist yet. CI is offline and deterministic by default; live provider tests are
opt-in. Performance figures remain targets until measured on named hardware.

## Documentation

| Document | Role |
|---|---|
| `README.md` | Product summary (this page) |
| [`Orbyte_BUILD_BLUEPRINT.md`](Orbyte_BUILD_BLUEPRINT.md) | The canonical engineering specification |
| [`CLAUDE.md`](CLAUDE.md) | Operating rules for coding agents working on this repository |
| [`REVISION_2_AUDIT.md`](REVISION_2_AUDIT.md) | Change record, not a competing specification |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) · [`docs/SECURITY.md`](docs/SECURITY.md) · [`docs/TESTING.md`](docs/TESTING.md) | Deeper dives |
| [`rust/PORT_REPORT.md`](rust/PORT_REPORT.md) | The Electron → Rust port: what was converted, test results, open items |

## Licence

No licence has been chosen yet: all rights reserved.
