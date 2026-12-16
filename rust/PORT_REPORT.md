# Orbyte → Rust port: report (2026-12-15)

Branch `rust-port`. The whole main process (every IPC channel, every extension backend) is now Rust in a Cargo
workspace under `rust/`, shipped as a Tauri 2 app (`rust/app`, binary `orbyte`). The React UI stays web (Monaco,
xterm, Excalidraw and Prettier have no Rust equivalent); it talks to Rust through the same `window.orbyte` bridge.
The Electron app is untouched and still builds and passes its tests.

## What was converted

| Crate | Replaces (src/main/…) | Channels | Rust lines |
|---|---|---|---|
| orbyte-core | ipc router, errors, redaction, process helpers | — | 1,040 |
| orbyte-app-services | app, projects, settings, secrets (DPAPI), storage, usage, DB + 9 migrations | 21 | 3,500 |
| orbyte-workspace | workspace files/watch/trash, terminal (ConPTY) | 16 | 2,919 |
| orbyte-git | git, GitHub (device sign-in, publish, PRs), Notion | 45 | 4,984 |
| orbyte-agents | providers, agent/task runner, approvals, patch engine, proof, testing | 26 | 9,716 |
| orbyte-context | project memory, skills, missions, SCM drafts, AI completion | 49 | 9,259 |
| orbyte-tools | tools (Docker, SQL, REST…), ESLint, voice | 12 | 2,201 |
| orbyte-web | Browser tab, Live Preview + its MCP server, live Chrome, IDE bridge | 34 | 6,810 |
| app (Tauri) | window, preload/bridge, dialogs, child webviews, CSP | — | 911 |

All **203** contract channels and the 16 event names are registered (a unit test checks this against
`channels.json`). Same `orbyte.sqlite`, same user-data folder (`%APPDATA%\orbyte-ide`), and GitHub/Notion tokens use
the same provider ids, so existing projects, settings and sign-ins carry over.

## Test results (all run, output inspected)

- **Rust:** `cargo test --workspace`: **488 passed, 0 failed, 6 ignored** (with the voice engine built in) (incl. the memory-hook and full-mission tests) (real Docker; two need network).
  Many tests use real git repos, a real ConPTY shell, a real loopback WebSocket, and fake CLIs run through Node.
- **UI end-to-end against the Tauri build** (the existing Playwright specs, launched through
  `tests/e2e-tauri/patch.cjs` over the WebView2 DevTools port): **102 of 105 passed** after the Electron removal;
  the 3 failures were `live-chrome.spec.ts` (a forwarded click that did not reach the page, then two tests that
  needed that page), which passed 4/4 run alone. They also failed in the full run before the removal: an ordering
  problem between specs, not yet diagnosed. Earlier full runs: 104/104.
  - The harness stands in for Electron's main process: specs that replace an `ipcMain` handler, answer
    `dialog.showMessageBox`, send window events, run script in child pages, resize or zoom now drive the Tauri app
    through debug-only hooks (`rust/app/src/e2e.rs`, on only with `ORBYTE_E2E_HOOKS=1` in debug builds).
  - Four Electron-only shell checks (app://orbyte origin, webPreferences, a second BrowserWindow) were removed with
    Electron; `tests/e2e-tauri/shell-tauri.spec.ts` covers the same guarantees (4 passed).
  - The last failure (a `target=_blank` link that opened nothing) was not WebView2: `tauri-plugin-opener` injects a
    script into every webview, browser tabs included, that cancels `_blank` / Ctrl / Shift link clicks and asks the
    system browser to open them, which a tab page may not do. It is now built with `open_js_links_on_click(false)`.
- **UI unit tests (vitest):** 319 passed after the removal (the other ~1,300 tested the deleted Electron main
  process; the Rust crates' tests cover that logic now). Typecheck clean.
- **Electron regression (before removal):** the full Electron UI suite, 102 passed, after the shared UI and contract changes. Earlier: `tests/e2e/shell.spec.ts` on Electron, 10 passed (one test was made race-free:
  click a controlled radio, then wait for it to become checked).

## Fixed while connecting the crates

- Mission steps no longer write first-run project memory (`.orbyte/context/*`) into their worktree, which made every
  step fail its owned-paths check.
- Closing the app now stops every terminal shell and agent run (a running shell used to outlive the Tauri app).

- GitHub/Notion tokens were saved under new names; changed to the Electron provider ids (`github`, `notion`).
- The agent engine's folder-confirm dialog, Antigravity tools dialog and preview MCP config are now installed
  (`app/src/hooks.rs`); without them agent runs would have started without the "Run an agent in this folder?" prompt.
- E2E support matching Electron (debug builds only): `ORBYTE_USER_DATA_DIR`, `ORBYTE_E2E_WORKSPACE` (folder picker
  and confirms), `ORBYTE_E2E_HOME` (WebView2 will not start with a changed USERPROFILE).
- The app now closes its window normally in tests so WebView2 saves localStorage (layout survives a restart).

## Open items

1. **Agent memory and skills are connected** (`app/src/hooks.rs`, covered by a test against a real database and project
   folder): approved project memory is sent with each run, the first run in a folder sets memory up, handoffs and
   observed facts are written, matching skill notes are added, and an automatic STATE.md draft is proposed after
   runs that changed files. Differences from Electron: the automatic draft is one model call rather than a visible
   chat. Finished runs and newly waiting sessions now show a Windows notification (fixed texts only) and flash the
   taskbar button while the window is in the background (`app/src/notify.rs`).
2. ~~Missions as one model call~~ — done: each step is a recorded agent task in its worktree, with model, effort,
   pinned memory and a task id in status (app test runs a two-step mission with a scripted `claude`).
3. ~~Live Chrome full screen~~ — not an app bug: an earlier test leaves the Preview window in front, and a page can
   only go full screen in the active window. The spec now focuses the main window first (a real click does that).
4. **Tauri limits:**
   - Done: the window is frameless like Electron's hidden title bar. The top bar drags it (WebView2 non-client
     regions), and the app draws minimize / maximize / close (`WindowControls.tsx`, new `app:window` channel and
     `AppInfo.windowControls`; Electron keeps its native buttons).
   - Done: sign-in pop-ups (`window.open` with a size) open as a small child window linked to the page (opener,
     postMessage and self-close work), with the tab's profile, guards and request filter, and no app access.
   - Done: browser shortcuts work while a page has focus, as in Electron: Ctrl+T / Ctrl+Shift+N / Ctrl+W,
     Ctrl+R / F5, Alt+Left / Right, Ctrl+Tab / Ctrl+Shift+Tab, Ctrl+L in the Browser tab; F11 / Escape for full screen
     in the Preview window. WebView2's accelerator-key event takes them before the page (`ViewSpec.keys`).
   - Done: Live Preview DevTools dock under the page (page 60%, DevTools 40%), as in Electron. WebView2 cannot
     draw DevTools into a view, so the Preview's pages get their own WebView2 environment (still InPrivate) with a
     local DevTools port (`--remote-debugging-port=0`, 127.0.0.1 only), and a docked view loads the DevTools front
     end from that port; it may load nothing else. **Risk, accepted by the user:** while a Preview runs, any program
     on this computer can connect to that port without a password and control the Preview pages (read them, run
     script, navigate). The Browser tab and the app's own window have no port. Without the port (e.g. it could not
     open) DevTools fall back to their own window.
   - Done: Vite dev mode, `npm run dev:tauri` (`scripts/tauri-dev.mjs`): the renderer's dev server
     (`electron-vite dev --rendererOnly`, localhost:5173 = `devUrl` in `tauri.conf.json`) with hot reload, and a dev
     build of the app (no `custom-protocol` feature) kept as `orbyte-dev.exe`; the normal `orbyte.exe` is rebuilt so
     the UI tests are unaffected. Only dev builds trust that origin; release builds ignore `devUrl`. Closing the app
     stops the server.
   - Done: see-through window (Settings > "Let the desktop blur through the window"). The window is created
     transparent but painted opaque; turning it on sets Windows 11 acrylic (`set_effects`, the material Electron's
     `setBackgroundMaterial('acrylic')` uses) and clears the background, theme changes keep it clear. Checked on
     screen: with the page cleared the blurred desktop shows through. In the light theme the shared page styles
     leave most surfaces nearly opaque, the same in Electron. UI test in `shell.spec.ts` (both apps).
   - Fixed: `workspace.spec.ts` "no cap on open projects" sometimes stopped at 4 of 6 project tabs. A + pressed while
     the previous project's folder was still opening reused that project (it still looked empty); a late, older
     project-list answer could do the same. Each + now waits for the previous one, and only the newest list answer
     is applied (`src/renderer/src/main.tsx`; affects Electron too). 0 failures in 20 runs, from about 1 in 6.
   - Fixed: the Tauri app icon was a placeholder ring; it is now the Orbyte logo (the Electron app still ships no
     icon of its own).
5. **Voice:** on-device dictation now works in the Tauri app (sherpa-onnx 2.0.1 + Parakeet, the app's default `voice`
   feature). It links the DLLs npm already installs (`rust/scripts/sherpa-libs.sh` makes import libraries; nothing is
   downloaded at build time). Checked with real speech: the app heard "Open the Settings panel and turn on Dark Mode."
   word for word, with live partial text. A release must ship `sherpa-onnx-c-api.dll`, `onnxruntime.dll` and
   `onnxruntime_providers_shared.dll` beside `orbyte.exe`: Windows 11 has its own older onnxruntime.dll in System32,
   and the app now refuses it with a clear message instead of crashing. Gradio job runner not ported (it was JS-only).
6. `context:delete` now sends `.orbyte/context` to the Recycle Bin as Electron does (`orbyte-core::trash`, the same
   `trash` crate as the Explorer's delete), falling back to `<userData>/trash` where there is none. Skills downloads
   use `ureq` while other crates use `reqwest` (could be unified to shrink the build). The Gradio job runner needs no
   port: Electron never calls it either (only its own tests do), and Gradio providers fail clearly in both.
7. **Release build and installer:** `cargo build --release -p orbyte` (48 MB exe), then `bash rust/installer/build.sh`
   makes `rust/target/Orbyte-<version>-setup.exe` (32 MB) with plain NSIS: a per-user install (no admin prompt) of
   the exe and speech DLLs, a Start menu shortcut, an uninstall entry and the app id Windows needs for notifications.
   It refuses to install without the WebView2 runtime. Tested: a silent install into a temporary folder; the installed
   release passed `shell-tauri.spec.ts` (4/4) and transcribed real speech; the silent uninstall removed the files,
   shortcut and registry keys and kept `%APPDATA%\orbyte-ide`. Not done: **code signing** (needs your certificate;
   unsigned installers show a SmartScreen warning) and auto-update.

## How to run

```
npm run dev                             # the app with the UI on Vite (hot reload)
npm run build && cd rust && cargo build -p orbyte   # debug app: rust/target/debug/orbyte.exe
npm run test:rust                       # cargo test --workspace
npx playwright test                     # UI tests against the debug app (the config loads the harness)
npm run dist                            # release app + unsigned installer
```

## Electron removed

The Electron app is gone from this branch (`main` still has it): `src/main` (the main process), `src/preload`,
`electron.vite.config.ts`, the Electron Playwright config, the `electron`, `electron-builder`, `electron-vite`,
`node-pty` and `@gradio/client` packages, the electron-builder settings, 109 unit/integration test files of the main
process, and the old build output (`release/`, 1.1 GB, and `out/main`, `out/preload`). What stays, because the Tauri
app uses it: the React UI (`src/renderer`), the shared contracts (`src/shared`, which `channels.json` mirrors), the
UI tests (now driving the Tauri app only), `@playwright/mcp` and `chrome-devtools-mcp` (the agent's browser test
tools), `sherpa-onnx-node` (its DLLs feed the speech build) and `ws`, `prettier`, `fflate` (used by the UI or tests).
The UI builds with plain Vite (`vite.config.ts`, same output). The specs still use Playwright's Electron API, which the
harness answers; `tests/e2e/electron-api.d.ts` declares the part they use. `src/main/boards.ts` moved to
`tests/fixtures/boards.ts` (the expected output for `board-live.spec.ts`). CI now runs the Rust tests and app build
instead of the Electron UI tests (not run on GitHub yet: nothing is pushed). `npm run test:real` (real signed-in
CLIs) was pointed at the Tauri app but not run. Rust doc comments still name the TypeScript files they were ported
from; those files are in `main`'s history.

## Disk cleanup (inside project folders only; all regenerable)

- `Orbyte/rust/target/debug/incremental` (Cargo incremental cache), ~2.2 GB, twice; incremental builds are now off
  in `rust/.cargo/config.toml`.
- Build outputs of other projects in Downloads: `3dshelfscan/.next` (507 MB),
  `aivision-landing/ai-vision-product-page/.next` (481 MB), `Plain/web/.next` (103 MB), `Plain/rust-core/target`
  (482 MB). They are recreated on the next build of each project.

## Disk space used during this work

- Removed `rust/target/debug` (debug build cache, 8.0 GB) so the release build fit; `cargo build -p orbyte`
  regenerates it.
