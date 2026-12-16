<div align="center">

<img src="rust/app/icons/icon.png" width="96" alt="Orbyte logo: a planet with an orbit and a moon">

# Orbyte

**An AI coding workspace for Windows where agents propose and you decide.**

<a href="https://github.com/raj742133/Orbyte/releases/latest/download/Orbyte-Setup.exe"><img src="docs/images/download.svg" width="400" alt="Download the Orbyte installer for Windows"></a>
<br>
<sub>Windows 10/11, 64-bit · installs for your user, no admin prompt · unsigned, so SmartScreen may ask: <b>More info → Run anyway</b></sub>

![Rust](https://img.shields.io/badge/Rust-Tauri%202%20%2B%20tokio-b7410e?logo=rust&logoColor=white)
![Platform](https://img.shields.io/badge/app-Windows%2010%20%C2%B7%2011-0078d4)
![Agents](https://img.shields.io/badge/agents-Claude%20Code%20%C2%B7%20Antigravity-185bc5)
![Voice](https://img.shields.io/badge/voice-on%20device-238a4f)
![Checks](https://img.shields.io/badge/Rust%20checks-488%20passing-2e7d32)

<img src="docs/images/orbyte-code-dark.png" alt="Orbyte in the IDE layout, dark theme: the AI Assistant, a TypeScript file in the editor and the Explorer" width="880">

<sub>Real UI from the running app: the AI Assistant, the editor and the Explorer, in the dark theme.</sub>

</div>

---

## What it is

Orbyte is a desktop coding environment with AI agents built in, for people who want the help without handing
over the keys. Open a folder and you get an editor, a terminal, Git, a live preview and an AI Assistant in one window.

**The agents are yours.** Orbyte runs the Claude Code and Antigravity command-line tools already installed on your
PC, with their own sign-in. It never sees your password or token, and your plan's quota is the only quota.

**Nothing changes without you.** An agent's edits come back as a patch. You read it, approve it hunk by hunk, or
throw it away. Approving a patch approves that patch only: not a command, not network access, not a push.

**Everything is recorded.** Each run keeps a timeline of what the agent read, proposed and ran, with secrets
redacted, so you can see exactly how a change came about.

It is one app, written in Rust (Tauri 2) with a React interface. Nothing is uploaded except what you send to the
agents you chose.

<table>
<tr>
<td width="50%"><img src="docs/images/orbyte-agent-light.png" alt="The Agent layout in the light theme: projects and chats, the AI Assistant and a Board"><br><sub><b>Agent layout:</b> projects and chats, the Assistant, and a Board side by side.</sub></td>
<td width="50%"><img src="docs/images/orbyte-extensions-dark.png" alt="The Extensions view in the dark theme: Prettier, ESLint, snippets, Error Lens and more"><br><sub><b>Extensions:</b> Orbyte's own versions of popular editor tools, each one a switch.</sub></td>
</tr>
</table>

## How it works

```mermaid
sequenceDiagram
    participant You
    participant O as Orbyte
    participant A as Agent CLI (Claude Code / Antigravity)
    You->>O: Ask for a change in the Assistant
    O->>A: Run it with your sign-in, in the project (or its own Git worktree)
    A-->>O: Proposed edits
    O->>O: Turn them into a patch, record the run, redact secrets
    O-->>You: The patch, hunk by hunk
    You->>O: Approve (or reject)
    O->>O: Re-check the files, write them atomically
    O-->>You: Proof Mode: tests and checks, passed / failed / unverified
```

## Features

| | |
|---|---|
| **Two agents, your sign-in** | Claude Code and Antigravity run as their own CLIs. Connect, sign in in their own window, and pick one per chat. Orbyte never installs them and never reads their credentials. |
| **Patches you approve** | Every edit arrives as a diff. Approve or reject each hunk. Files are re-checked before writing, so a file you changed meanwhile is never overwritten. |
| **Flight Recorder** | A timeline of every run: what was read, proposed, approved and run, with secrets redacted. |
| **Missions** | Multi-step jobs where each step is its own recorded agent run in its own Git worktree, apart from your checkout. |
| **Proof Mode** | Runs the project's checks and marks a change `passed`, `failed`, `skipped` or `unverified`, with the evidence. |
| **Project memory** | Decisions and facts you approve are kept with the project and given to every run, so you stop repeating yourself. |
| **Skills from GitHub** | Inspected without running anything, installed switched off, and enabled only after you review them. |
| **A real editor** | Monaco with tabs, Markdown preview, inline suggestions, Find in files and a command palette. Prettier, ESLint, snippets, Error Lens and more in **Extensions**. |
| **Terminal** | Real Windows terminals (ConPTY), PowerShell by default, several at once. |
| **Git** | Diffs, Source Control, a Git graph and commit messages drafted from your changes. A draft is only a draft: nothing is committed for you. |
| **Live Preview** | Your dev server in a locked-down private view with no access to the app, and DevTools docked underneath. |
| **Browser and Live Chrome** | A built-in browser with real tabs, and a live Chrome view for pages that need a full browser. |
| **Voice** | Dictation and voice commands with Parakeet, running on your PC. No audio leaves the computer. |
| **Boards and notes** | Excalidraw boards and a notepad beside your code. |
| **Several projects** | Open as many as you like, each in its own tab with its own colour, and switch with `Ctrl+1`…`9`. |
| **Your look** | Light, dark or system theme, eight accent colours, a background image, and a see-through window on Windows 11. |
| **Notifications** | Windows notifications when a run finishes or an agent needs you, only while Orbyte is in the background. |
| **Updates** | **Check for updates** asks GitHub for a newer release; **Install** downloads this repository's installer, asks once more, and runs it. Nothing happens until you press the button. |

<div align="center">
<img src="docs/images/orbyte-settings-light.png" width="880" alt="Settings, Appearance: theme, accent colours, background image, see-through window and updates">
<br>
<sub>Settings: theme, accent, background image, the see-through window and updates.</sub>
</div>

## Download

<div align="center">

<a href="https://github.com/raj742133/Orbyte/releases/latest/download/Orbyte-Setup.exe"><img src="docs/images/download.svg" width="400" alt="Download the Orbyte installer for Windows"></a>

</div>

**Windows 10 or 11, 64-bit.** Run `Orbyte-Setup.exe`. It installs for your user only (no admin prompt) into
`%LOCALAPPDATA%\Programs\Orbyte`, adds a Start menu shortcut and an uninstall entry, and keeps your settings when you
uninstall. It is not code-signed yet, so SmartScreen may say "unknown publisher": choose **More info**, then
**Run anyway**.

Orbyte's window uses Microsoft's WebView2, which is part of Windows 11. On an older Windows 10 the installer tells
you if it is missing. To use the agents, install [Claude Code](https://docs.anthropic.com/en/docs/claude-code) or
the Antigravity CLI and sign in to it; Orbyte finds them by itself.

## Build from source

You need [Node.js 24](https://nodejs.org/), [Rust](https://rustup.rs/) (stable, MSVC) and Windows 10 or 11.

```powershell
git clone https://github.com/raj742133/Orbyte; cd Orbyte; npm ci
bash rust/scripts/sherpa-libs.sh   # once: the speech engine's DLLs, from node_modules
npm run dev                        # the app, with hot reload
```

| Command | What it does |
|---|---|
| `npm run dev` | Runs the app with the UI on the Vite dev server (hot reload). |
| `npm run build` | Builds the UI into `out/renderer`; the app embeds it. |
| `cargo build -p orbyte` *(in `rust/`)* | The debug app, `rust/target/debug/orbyte.exe`. |
| `npm test` · `npm run test:rust` | UI unit tests (Vitest) · backend tests (`cargo test`). |
| `npm run test:e2e` | Builds everything, then drives the real app with Playwright. |
| `npm run dist` | The release app and installer, `rust/target/Orbyte-<version>-setup.exe`. |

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
  P["Preview and browser views<br/>private WebView2, no bridge"]
  W -- "window.orbyte.*" --> B --> R
  R --> S & WS & G & AG & CX & WEB & T
  WEB --> P
  AG -. "your own sign-in" .-> CLI[(Claude Code ·<br/>Antigravity CLIs)]
```

The interface has no Node or file access. It reaches the backend only through a narrow typed bridge
([`rust/app/src/shim.rs`](rust/app/src/shim.rs)) to one IPC command that checks which view is calling and from where,
and every request is validated on both sides. Orbyte was first built on Electron; how it moved to Rust, and how that
was tested, is in [`rust/PORT_REPORT.md`](rust/PORT_REPORT.md).

<details>
<summary><b>Stack</b></summary>

| Area | Choice |
|---|---|
| Desktop | Tauri 2 (Rust, WebView2), Windows-first; the Cargo workspace in [`rust/`](rust/) |
| UI | React + TypeScript + Vite, native CSS with semantic custom properties |
| Editor | Monaco |
| State / validation | Zustand / Zod in the UI, typed serde requests in Rust |
| Terminal | xterm.js + portable-pty (ConPTY) |
| Storage | SQLite (rusqlite, bundled) |
| Secrets | Windows DPAPI (CryptProtectData) |
| Preview | Child WebView2 views in an isolated private profile, with no app bridge |
| Voice | sherpa-onnx + Parakeet, on device |
| Tests / packaging | Vitest, React Testing Library, `cargo test`, Playwright against the real app, NSIS ([`rust/installer`](rust/installer)) |

</details>

<details>
<summary><b>Repository layout</b></summary>

| Path | Contents |
|---|---|
| [`src/renderer`](src/renderer) | The React UI |
| [`src/shared`](src/shared) | IPC channel list, request and response schemas, shared types |
| [`rust/app`](rust/app) | The Tauri app: windows, the bridge, native shell features |
| [`rust/crates`](rust/crates) | Backend crates: core, app-services, workspace, git, agents, context, tools, web |
| [`rust/installer`](rust/installer) | The NSIS installer script |
| [`tests`](tests) | Unit tests, Playwright UI tests (`tests/e2e`) and the harness that drives the app (`tests/e2e-tauri`) |
| [`docs`](docs) | Architecture, security, testing, plans and gate reports |

</details>

## Principles and security

- **Models propose; trusted backend services authorize and execute.**
- **You own the credentials, endpoints and quota.** Nothing is hard-coded to the creator's accounts or Spaces.
- **Approval-first by default.** Autonomous runs are bounded by time, iterations, tool calls and resource limits.
- **Everything from outside is untrusted:** prompts, repository files, skills, model output, terminal output and web content.
- **Capabilities and pricing stay `unknown` until verified.**
- **The interface stays lightweight, accessible, geometric and measured.**

<details>
<summary><b>Safety rules every feature follows</b></summary>

- Canonicalize paths, enforce workspace boundaries, resolve symlinks, and re-check before writes.
- Exclude `.env*`, credentials, keys, binaries, dependencies and generated folders from context by default.
- Use provider tokenizers where available; otherwise estimate conservatively with a safety margin, compaction and
  overflow reporting. Byte ratios are heuristics, not token counts.
- Apply patches only after hash revalidation; abort on concurrent edits; preserve line endings; write atomically.
- A Git worktree isolates changes from the primary checkout; it is **not** an OS security sandbox.
- Approval of a diff authorizes only that diff: not commands, network access, credentials or publishing.
- Secrets use DPAPI (OS-backed encryption). It is not a Windows Credential Manager API and does not protect against
  malicious processes running as the same user.

**Skills:** GitHub skill discovery is static: no scripts, package installs or hooks run during inspection. Agent
Skills, MCP servers, CLI tools, extensions and templates are kept separate. Revisions and checksums are pinned;
skills install disabled and pending review, load instructions on demand, and can never grant permissions.

**Preview:** a supervised loopback server and isolated WebView2 views with no app bridge. Loopback is not inherently
trusted: the process and origin are verified, navigation, pop-ups and local access are restricted, DevTools attach
and detach are managed, and processes are cleaned up.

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

## The four flagship systems

| System | What it does |
|---|---|
| **Model Router** | Capability-aware selection, manual override, explainable decisions and governed fallback. |
| **Flight Recorder** | A redacted timeline of route decisions, tool calls, approvals, diffs, commands, diagnostics, checkpoints and recovery. |
| **Proof Mode** | Verification profiles with evidence-backed `passed`, `failed`, `skipped` and `unverified` states. |
| **Mission Control** | Bounded DAG coordination; multi-agent execution follows proven single-agent reliability. |

**Route → Execute/Coordinate → Record → Verify.** The Flight Recorder spans the whole lifecycle.

## Roadmap

> [!NOTE]
> Under active development. The specification leads; a feature counts as complete only after its acceptance gate
> passes. [`docs/IMPLEMENTATION_PLAN.md`](docs/IMPLEMENTATION_PLAN.md) §6 lists which phases have a recorded gate.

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

Test the current phase and affected regressions; run the full suite at milestone and release gates. CI is offline
and deterministic by default; live provider tests are opt-in. Performance figures remain targets until measured on
named hardware.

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
