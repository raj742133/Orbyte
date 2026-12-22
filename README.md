<div align="center">

<img src="docs/images/banner.svg" width="880" alt="Orbyte: your agents, your rules, one Windows workspace">

<br>

<a href="https://github.com/raj742133/Orbyte/releases/latest/download/Orbyte-Setup.exe"><img src="docs/images/download.svg" width="400" alt="Download the Orbyte installer for Windows"></a>
<br>
<a href="https://orbyte-pi.vercel.app"><b>orbyte-pi.vercel.app</b></a> · <a href="https://orbyte-pi.vercel.app/features/">Features</a> · <a href="https://orbyte-pi.vercel.app/changelog/">Changelog</a>
<br>
<sub>Windows 10/11, 64-bit · 31 MB · installs for your user, no admin prompt · unsigned, so SmartScreen may ask: <b>More info → Run anyway</b></sub>

<br><br>

![Rust](https://img.shields.io/badge/Rust-Tauri%202%20%2B%20tokio-b7410e?logo=rust&logoColor=white)
![Platform](https://img.shields.io/badge/app-Windows%2010%20%C2%B7%2011-0078d4)
![Agents](https://img.shields.io/badge/agents-Claude%20Code%20%C2%B7%20Antigravity-185bc5)
![Voice](https://img.shields.io/badge/voice-on%20device-238a4f)
![Checks](https://img.shields.io/badge/Rust%20checks-529%20passing-2e7d32)
![UI tests](https://img.shields.io/badge/UI%20tests-Playwright%20on%20the%20real%20app-6f42c1)

<img src="docs/images/tour.gif" width="880" alt="A tour of Orbyte: the editor with an agent's answer, the Assistant, a Board, Extensions, Missions, Notes and the Agent layout">

<sub>Real UI, recorded from the running app on a demo shop project: Code, Assistant, Board, Extensions, Notes and the Agent layout.</sub>

</div>

---

## What it is

Orbyte is a desktop code editor for Windows with AI agents built in. You open a folder, ask for a change in plain
words, and an agent writes it. Then **you** decide what lands.

- **Your agents, your sign-in.** Orbyte drives the **Claude Code** and **Antigravity** CLIs already on your PC.
  Your plan pays for the runs. Orbyte never asks for your agent passwords.
- **Nothing is written until you approve it.** Every edit comes back as a diff with a checkbox per change.
  Approving a diff approves that diff only: not a command, not network access, not a push.
- **Every run is on the record.** A redacted timeline of what the agent read, proposed and ran.
- **Everything in one window.** Editor, terminal, Git, an isolated live preview, a browser, boards and notes.

One 31 MB installer. The backend is Rust (Tauri 2) and the interface is React.

## A change, start to finish

The screenshots below are the real app working on a small demo shop. The agent's reply is staged, so no model was
called to make them.

<table>
<tr>
<td width="50%" valign="top">

**1 · Ask**

*"Add a 10% discount for orders of $100 or more, and make checkout use it."* The agent reads the project, explains
what it will change, and shows the key code. `Ctrl+L` puts the lines you selected in the editor into the prompt.

</td>
<td width="50%"><img src="docs/images/hero-dark.png" alt="The Assistant's answer beside cart.ts in the editor"></td>
</tr>
<tr>
<td width="50%"><img src="docs/images/review-dark.png" alt="The proposed edit to src/cart.ts: three changes with checkboxes, Approve and Reject"></td>
<td width="50%" valign="top">

**2 · Review the patch**

The edit opens as a diff. Each change has its own checkbox (*Change 1 · L11–14 · +4 −0*), so you keep
the parts you want. **Approve** writes them. Files are re-checked first, so an edit you made meanwhile is never
overwritten. **Reject** throws the patch away.

</td>
</tr>
<tr>
<td width="50%" valign="top">

**3 · See it running**

**Live Preview** starts your `npm run dev` and opens the page in its own locked-down window, an InPrivate WebView2
with no access to Orbyte. DevTools dock underneath, and console errors are collected for the agent.

</td>
<td width="50%"><img src="docs/images/preview-devtools.png" alt="The demo shop in the Orbyte Preview window with DevTools docked below"></td>
</tr>
<tr>
<td width="50%"><img src="docs/images/board-light.png" alt="A Board with the checkout flow drawn as a diagram"></td>
<td width="50%" valign="top">

**4 · Sketch, commit, move on**

Draw the flow on a **Board** (Excalidraw, saved as a file in your project). **Source Control** drafts the commit
message from your changes. It is only a draft: you press Commit.

</td>
</tr>
</table>

## Features

### Agents

| | |
|---|---|
| **Claude Code and Antigravity** | Each runs as its own CLI with its own sign-in. **Sign in** opens their login in a terminal; **Connect** adds them. Pick the agent, model and effort per chat. A newer model than the list? Choose **Other model…** and type its id; the CLI decides whether it exists. |
| **Ask or Auto** | *Ask* (the default) waits for your approval on every patch. *Auto* is opt-in per run, bounded by time and tool calls, and offers **Undo this run** afterwards. |
| **Readable answers** | Replies render as Markdown with highlighted code, and file names in them open the file. |
| **Chats that branch** | **Fork from here** on any answer starts a new chat from that point. **Ask in side chat** opens a drawer for a quick question without derailing the main one. |
| **Missions** | A multi-step job where each step is a recorded agent run in its own Git worktree, apart from your checkout. The plan shows as a list of steps you can read before you start it. |
| **Steps that check themselves** | Optional: after each step, Orbyte runs your lint, typecheck, test or build scripts in its worktree and gives failures back to the agent to fix, up to 3 times. A step still failing is kept and marked, not merged by itself. |
| **Second opinion** | Optional: the other connected agent (Claude Code or Antigravity) reviews each step's diff; the issues it finds go back to the step's agent once. |
| **Parallel steps** | When every step lists the files it owns, steps that do not depend on each other run side by side (up to 3), each in its own worktree. |
| **Flight Recorder** | Every run keeps a timeline of what was read, proposed, approved and run, with secrets redacted. **Timeline** puts a chat's steps on a scrubber, with **Undo from here** on any message (later changes are reverted, earlier ones stay) and **Fork from here** on any step. |
| **Before you approve** | **Check before approving** runs the project's lint, typecheck and test scripts on a scratch copy with the change applied; your files are untouched. **Second opinion** sends the diff to the other agent in a side chat. Tick *Check every change* to run checks on each one. |
| **Context picker** | While you type, files that match the request (by name, by what they contain, and what you changed in Git) show up under the box; a click adds them as `@file`. |
| **Mission templates** | Five built-in recipes (upgrade a dependency, add tests, fix lint, write docs, an accessibility pass) with fill-in fields, and your own saved plans. |
| **Usage history** | Runs, tokens and agent time per day and per agent, for this project or all of them, with a warning when a 5-hour window is nearly used up. |
| **Move a chat** | **Export** a chat to a file and **Import chat…** on another PC; it opens as a new chat in that folder. |
| **Proof Mode** | Runs the project's checks and marks a change `passed`, `failed`, `skipped` or `unverified`, with the evidence. |
| **Project memory** | Decisions and facts you approve are stored with the project and given to every run. |
| **Skills** | Agent Skills from GitHub are inspected without running anything, installed switched off, and enabled after review. |
| **Claude Code IDE link** | A Claude Code session in the terminal sees your open file and selection. `Ctrl+Alt+K` mentions the file to it. |

### Editing

| | |
|---|---|
| **Monaco editor** | Tabs, Markdown preview, inline suggestions, go to line, word wrap, reopen closed tab. |
| **Search everything** | `Ctrl+P` is one box for files, chats, what was said in them and text inside your code. `Ctrl+Shift+F` searches every file, `Ctrl+Shift+P` runs any command. |
| **Extensions** | Orbyte's own versions of Prettier, ESLint, ES7 React snippets, Auto Rename Tag, Path IntelliSense, Error Lens, a REST client, SQL tools and more (27 in all), each one a switch. |
| **Terminal** | Real Windows terminals (ConPTY), PowerShell by default, several tabs, find, and links that open with `Ctrl`+click. Start a dev server and Orbyte notices its address and offers to open it. |
| **Git** | Diffs, staging, commit, amend, undo last commit, branches, publish, a Git graph, and drafted commit messages. Pull requests get a description drafted from the branch's commits, and each open PR shows its CI status. |
| **Problems** | ESLint and TypeScript problems inline (Error Lens) and in one list. |
| **Command palette** | `Ctrl+Shift+P` reaches every panel, layout, theme, accent, editor option and settings switch. |
| **Problem reports** | Crashes, window errors and freezes are noted on your PC. Settings > *Make a report* builds a redacted report you can copy or attach to a new GitHub issue; nothing is sent on its own. |

### Preview and browser

| | |
|---|---|
| **Live Preview** | Starts your dev server, opens it isolated, docks DevTools, captures console errors, and stops the server when you close it. **Point and fix**: click an element in the page, say what should change, and the agent gets its selector, text, HTML and styles. |
| **Browser** | A built-in browser with real tabs, history and `Ctrl+T` / `Ctrl+W` / `Ctrl+L`, also while a page has focus. A new tab lists the servers running in your terminal. |
| **Live Chrome** | A real Chrome running in the background, streamed into Orbyte with mouse and keys passed through, for pages that need a full browser. External sites are refused unless you allow them. |

### Voice, boards, notes

| | |
|---|---|
| **Voice commands** | Hold the microphone in the title bar, or hold `Ctrl+Alt+Space`, say *"open the Settings panel and turn on dark mode"*, let go. Parakeet runs on your PC; no audio leaves it. Also *"ask the agent to…"*, *"approve the change"* and *"read the summary"*. |
| **Dictation** | Dictate into the chat or your notes, with live partial text. |
| **Boards** | Excalidraw boards saved as `.excalidraw` files in your project. Agents can draw diagrams on them. Start from a template: a kanban board, a flowchart or a system map. |
| **Notes** | A notepad per project, plus Today and To-do lists. |

## Make it yours

<div align="center">
<img src="docs/images/themes.gif" width="880" alt="The same screen cycling through the eight colour themes: Orbyte, Catppuccin, Tokyo Night, Rosé Pine, Nord, Gruvbox, Dracula and Everforest">
<br>
<sub><b>Eight colour themes</b>, each in light and dark: Orbyte, Catppuccin, Tokyo Night, Rosé Pine, Nord, Gruvbox, Dracula and Everforest. The editor and terminal follow. Eight accent colours on top.</sub>
</div>

<br>

<table>
<tr>
<td width="50%"><img src="docs/images/orbyte-agent.png" alt="The Agent layout: projects and chats, the Assistant and a Board"><br><sub><b>Two layouts.</b> <i>IDE</i> is Explorer on the left, editor in the middle, Assistant on the right, like VS Code; <i>Agent</i> puts chats first, with projects down the side. <code>Ctrl+Alt+L</code> switches.</sub></td>
<td width="50%"><img src="docs/images/layout-focus.png" alt="The IDE layout with the Explorer hidden: editor and Assistant side by side"><br><sub><b>Hide what you do not need.</b> Two icons in the title bar (or <code>Ctrl+B</code> and <code>Ctrl+Alt+B</code>) hide the Explorer and the Assistant. They keep their state while hidden.</sub></td>
</tr>
<tr>
<td width="50%"><img src="docs/images/palette-dark.png" alt="The command palette, filtered to theme commands"><br><sub><b>Command palette.</b> Every action, by name.</sub></td>
<td width="50%"><img src="docs/images/orbyte-extensions-dark.png" alt="The Extensions view"><br><sub><b>Extensions.</b> Turn on only what you use.</sub></td>
</tr>
</table>

### Keyboard

| Keys | Does |
|---|---|
| `Ctrl+P` · `Ctrl+Shift+F` · `Ctrl+Shift+P` | Go to file · find in files · command palette |
| `Alt+Space` | Command bar: type what you want in plain words |
| `Ctrl+1…9` · `Ctrl+Tab` | Switch project |
| `Alt+1…8` | Jump to Code, Assistant, Terminal, Board, Browser, Notes, Extensions, Missions |
| `Ctrl+N` · `Ctrl+Y` | New chat · past chats |
| `Ctrl+L` | Put the selected lines into the prompt as `@file#L1-5` |
| `Ctrl+Alt+L` | Switch between the IDE and Agent layouts |
| `Ctrl+B` · `Ctrl+Alt+B` | Hide or show the Explorer · the Assistant (IDE layout) |
| ``Ctrl+` `` · `Ctrl+Shift+N` | Show the terminal · new terminal |
| Hold `Ctrl+Alt+Space` | Voice command |
| `Ctrl+,` · `F1` | Settings · help, with every shortcut |

## Download

<div align="center">

<a href="https://github.com/raj742133/Orbyte/releases/latest/download/Orbyte-Setup.exe"><img src="docs/images/download.svg" width="400" alt="Download the Orbyte installer for Windows"></a>

</div>

| | |
|---|---|
| **System** | Windows 10 or 11, 64-bit. The window uses Microsoft WebView2, which is part of Windows 11; on an older Windows 10 the installer says if it is missing. |
| **Install** | Run `Orbyte-Setup.exe` (31 MB). It installs for your user into `%LOCALAPPDATA%\Programs\Orbyte`, with a Start menu shortcut and an uninstall entry. No admin prompt. |
| **From PowerShell** | `irm https://orbyte-pi.vercel.app/install.ps1 \| iex` downloads the latest installer, checks it against GitHub's SHA-256 and runs it, without the SmartScreen stop. [Read the script](website/public/install.ps1) first if you like. |
| **SmartScreen** | Not code-signed yet, so for the browser download Windows may say *unknown publisher*: **More info → Run anyway**. The SHA-256 is in the [release notes](https://github.com/raj742133/Orbyte/releases/latest). |
| **Agents** | Install [Claude Code](https://docs.anthropic.com/en/docs/claude-code) and/or the Antigravity CLI and sign in to them. Orbyte finds them by itself. |
| **Your data** | Settings, chats and project memory live in `%APPDATA%\orbyte-ide` on your PC. Secrets are encrypted with Windows DPAPI. Uninstalling keeps them. |
| **Updates** | **Settings → Check for updates** asks GitHub for a newer release; **Install** downloads it, checks it against the SHA-256 GitHub publishes, asks once more, and runs it. Opt-in: **Download updates in the background** does the download and check on its own and installs quietly when you close Orbyte. |

### Not there yet

- **Code signing:** the installer is unsigned, hence the SmartScreen prompt.
- **Windows only:** the code is cross-platform Rust, but only Windows builds are made and tested.
- **Codex and Hugging Face models:** planned. Gradio/ZeroGPU providers are recognised but cannot run tasks yet.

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
| `npm test` · `npm run test:rust` | UI unit tests (Vitest) · backend tests (500+, `cargo test`). |
| `npm run test:e2e` | Builds everything, then drives the real app with Playwright (122 UI tests). |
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
([`rust/app/src/shim.rs`](rust/app/src/shim.rs)) to one IPC command that checks which view is calling and from where;
every request is validated on both sides. Orbyte was first built on Electron; how it moved to Rust and how that was
tested is in [`rust/PORT_REPORT.md`](rust/PORT_REPORT.md).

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

Orbyte is licensed under the [GNU General Public License v3.0](LICENSE) (`GPL-3.0-only`). You may use, study, change and share it; if you distribute it or a modified version, you must do so under the same licence, with its source code.
