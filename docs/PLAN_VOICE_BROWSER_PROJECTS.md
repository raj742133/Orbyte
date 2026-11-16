# Plan: Voice, Preview Browser, Multi-project (rationale and impact, CLAUDE.md rule 15)

Status: PROPOSED, nothing implemented. Sources: three research reports (this session). Items marked (unverified) came
from model background knowledge and must be checked before implementation. Canonical spec remains Orbyte_BUILD_BLUEPRINT.md;
this note only records rationale and dependency/architecture impact.

## Order and why
1. **Multi-project core** first: it changes main-process architecture (singletons -> per-project context); voice and browser
   then attach to a project instead of being retrofitted.
2. **Preview browser** second: no new dependency, builds on the existing main-owned preview.
3. **Voice** last: adds the only native dependency and a model download.

## A. Multi-project (Warp-style)
Warp (docs.warp.dev, verified): one tab per agent, vertical tabs with agent/branch/dir/status, attention indicator when an
agent needs input, Agent Management Panel (running/waiting/finished), desktop notifications, git worktree per agent.
Design:
- App-level `ProjectRegistry` {id, rootPath, name, lastOpened}; chats stay in each project's sqlite file.
- `ProjectContext` {workspace, TaskRunner, PtyManager, preview} in `Map<projectId, ctx>`; one window, many projects.
- Every project-scoped IPC carries `projectId` (Zod); handler resolves the context; paths are checked against that root.
- Global caps with a queue (start: 3 agent runs, 6 PTYs). Approvals keyed by {projectId, taskId, action}; never shared.
- UI: project tabs/sidebar with status dots, running-agents panel, OS notifications built from structured fields (not model text).
- Optional worktree per concurrent run on the same repo. A worktree is change isolation, not a sandbox (rule 8).
Phases: (1) introduce `ProjectContext` with one instance, behaviour unchanged, all tests green; (2) registry + projectId in
schemas, default to the single project; (3) per-project runner/PTY + queue; (4) tabs, agents panel, notifications;
(5) worktrees, split panes, saved layouts; (6) session restore (design independently, Warp's restore docs not verified).
Dependencies: none. Risks: leaked module-level singletons (grep + two-context tests), approval leakage (regression test),
Windows worktree file locks (retry, ask before removal).

## B. Preview browser (Chrome-like) + agent-drivable
- Main owns one `WebContentsView` per tab on a dedicated partition; sandbox, contextIsolation, no preload.
  Tab strip, URL bar, back/forward/reload, device presets, screenshot in React; bounds sent over Zod IPC.
- DevTools via `setDevToolsWebContents` into a sibling view; emulation via `enableDeviceEmulation`/CDP; shots via `capturePage` (unverified API details).
- Agent: main-process tool set over `webContents.debugger` (navigate, click, type, AX-tree read, screenshot, console/network),
  Zod-validated, output wrapped as untrusted. No TCP debug port.
- Guards: allow only localhost/127.0.0.1/[::1] in will-navigate/redirect and webRequest; deny popups, permissions, downloads;
  IPC only from the shell frame; caps on tabs, logs, screenshot size.
- Optional later: external headless Chrome via `playwright-core` over a pipe (system Chrome, no browser download).
- Rejected: Lightpanda (AGPL, no native Windows), Obscura (young, no Windows build verified), puppeteer, chrome-remote-interface.
Status (2026-11-15): DONE: `WebContentsView` per tab (max 8, shared per-preview session, not one partition per tab), tab strip,
loopback-origin-only address bar (Zod, exact verified origin), back/forward/reload, device presets, per-tab loading and error
markers, find-in-page, zoom (50-300%), open tabs restored after a preview stop/start (in memory only, not across an app restart).
Also DONE: screenshot (PNG, JPEG fallback, 1280px/3.5MB cap), DevTools (detached window, `devtools:` allowed in the preview
session filter), and an agent tool set as Zod-validated IPC `preview:inspect` (text, accessibility tree via `webContents.debugger`,
click, type, console, network ring of 100). Output is redacted, capped at 40k chars and marked untrusted; the channel is a
'write' permission, so safe mode blocks it. Panel UI exposes all of it.
Update (2026-11-16): DONE: the preview tools are exposed to the Claude CLI through a loopback MCP server (`src/main/preview-mcp.ts`, bearer token,
Host check, Zod-strict args, click/type refused in safe mode); DevTools are docked under the page in the preview window; optional headless
Chrome is `src/main/external-browser.ts` (user-approved 2026-11-16, relaxes R29 for that module only): system Chrome/Edge, throw-away profile,
raw CDP over a loopback port with Node's WebSocket instead of `playwright-core` (no dependency), http(s) only, non-loopback origins and redirects
need a per-origin confirm, text capped and untrusted. It is NOT yet reachable from the UI, IPC or the agent (module + tests only).
UNVERIFIED: the real `claude` CLI accepting the inline `--mcp-config` and calling the tools in plan mode (needs the user's login and quota).
Dependencies: none required. Risk: view z-order/bounds sync with the React layout; prompt injection from page text.

## C. Voice transcription
- Capture: getUserMedia (echo/noise/AGC) -> AudioWorklet 16 kHz mono -> main over MessagePort. Mic permission allowed for audio only.
- Recognition: `sherpa-onnx-node` (Apache-2.0, win-x64 prebuilt; native addon, asarUnpack) in a utilityProcess, Silero VAD,
  streaming Zipformer; partials show grey in the composer, finals get timestamps. Never auto-send.
- Saved: MediaRecorder opus/webm chunks + `transcript.json` + `.vtt`; metadata in node:sqlite (model, duration, consent_at).
- Optional: offline re-pass with Whisper (sherpa-onnx offline or whisper.cpp); cloud ASR opt-in, off by default, labelled.
- Gaps and fixes: consent dialog + persistent recording indicator; retention setting + per-session/all delete; models pinned
  by URL+SHA-256+size, downloaded only after approval (rule 14); device unplug/denied states; bounded buffers, periodic partial
  flush; int8, 1-2 threads, unload when idle (R24). Web Speech API does not work in Electron.
- Must verify first: sherpa-onnx-node loads under Electron 45's ABI; real-time factor and RAM on the i5/7.7 GB target.
Dependencies: `sherpa-onnx-node` (+ `sherpa-onnx-win-x64`), models downloaded not bundled.

## Approval needed
1. Go with this order (A -> B -> C)?  2. OK to add `sherpa-onnx-node` once the load check passes?
3. OK to download models (size shown first) when you enable voice?

## C. Status (voice dictation, built)
Done: push-to-dictate mic button in the task composer. `sherpa-onnx-node` 2.0.1 (exact) runs a streaming zipformer en-20M int8
recognizer in a utilityProcess (`voice-worker`); the renderer streams 16 kHz Int16 PCM (ScriptProcessor, base64) over `voice:audio`;
partials and finals return as the `voice:text` event. Models: three per-file int8 downloads (~43.6 MB, not the 128 MB tar.bz2), pinned by
HF revision, size and SHA-256, hashed while streaming, downloaded only after a consent dialog, stored in userData/voice-models.
Mic permission is allowed only for audio-only requests from the app origins; the mic opens only after the button is pressed.
Not built (deliberately): Silero VAD (recognizer endpointing is used), saved audio/transcripts/retention, Whisper re-pass, cloud ASR.
Unverified: mic capture end to end in the real app; sherpa-onnx-node loading from a packaged (asar) build; CPU/RAM on the 7.7 GB target.

## Packaging
Added devDependency electron-builder 26.18.0 (exact) for 
pm run pack (unpacked win-x64 build in release/, gitignored; no signing, no installer). Rationale: needed to verify the packaged app; sherpa-onnx and node-pty are asarUnpack'd. Verified: the voice worker loads sherpa-onnx from the packaged app.asar and transcribes a WAV; Orbyte.exe starts. Not verified: mic in the packaged app, installer, signing, auto-update.

## C2. Whisper re-pass (accuracy)
Why: the streaming zipformer en-20M is too inaccurate on real speech. Change: the live text stays; when dictation stops, the worker
re-transcribes the audio captured in memory (never saved, capped at 5 minutes, 25 s pieces because Whisper decodes at most 30 s)
with Whisper small.en int8 via sherpa-onnx `OfflineRecognizer`, and the result replaces the live text unless the user edited the box.
Model: csukuangfj/sherpa-onnx-whisper-small.en at revision d9533f69affd85061aee349af7fea5cb2996dbbe, from huggingface.co only:
small.en-encoder.int8.onnx 112,442,483 B sha256 8bdac288...e462f; small.en-decoder.int8.onnx 262,223,042 B sha256 710ccf89...6fb;
small.en-tokens.txt 835,554 B sha256 306cd27f...d930 (full hashes in `voice-models.ts`). Total download now about 420 MB
(streaming 44 MB + Whisper 375 MB); the consent dialog shows the combined size; files already present are skipped.
R24: Whisper is loaded only after stop, 2 threads, and the worker process exits when finished, freeing the memory. Base.en (about 160 MB)
is a smaller alternative if small.en is too slow here. Unverified: real-mic accuracy, re-pass latency and RAM on the 7.7 GB machine,
and the real model run (not downloaded yet; needs the user's go-ahead).
Verified (real model, hashes matched): on a ~10 s public-speech WAV the streaming text ended "...the squalid quarter of the brafflels";
the Whisper re-pass returned "After early nightfall the yellow lamps would light up here and there the squalid quarter of the brothels."
about 5 s after stop (includes model load; i5-11260H, 2 threads). RAM was not measured; real-mic accuracy is still unverified.

### Model download progress
`voice:progress` (Zod `VoiceProgress`, throttled to ~100 ms) streams per-file and overall bytes from main; `voice:cancel` aborts the fetch and removes the `.part` file. The composer shows a determinate bar with percent and MB, Cancel, and an error with Retry. Consent dialog and streaming SHA-256 check are unchanged. Covered by unit tests with mocked fetch; not yet watched against a live ~420 MB download.
