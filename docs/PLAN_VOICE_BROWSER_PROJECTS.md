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
need a per-origin confirm, text capped and untrusted. Reachable from the UI and IPC (2026-11-16): channel `browser:read` ('write', so safe mode blocks it; Zod `{url}` strict), a "Read a web page" row
in the Preview panel showing the text as plain untrusted output. The per-origin approval is a NATIVE main-process dialog (`dialog.showMessageBox`,
same pattern as secrets), not a renderer dialog: a compromised renderer could click a renderer-side one. Loopback needs no approval; approval lasts
until quit. Tests: tests/e2e/browser-read.spec.ts (scheme/credential rejection, cancel refuses, loopback read + panel). Approving a real external
site was NOT exercised (no external network used). The Claude Code agent can also call it as the MCP tool `browser_read_page` (same per-origin native approval, refused in safe mode, result marked untrusted). Verified by unit tests with a stub reader only; a real `claude` CLI call is unverified. The MCP server is now offered whether or not the preview is running (preview tools then return a not-running error).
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
Not built (deliberately): Silero VAD (recognizer endpointing is used), saved audio/transcripts/retention, cloud ASR.
Unverified: mic capture end to end in the real app; sherpa-onnx-node loading from a packaged (asar) build; CPU/RAM on the 7.7 GB target.

## Packaging
Added devDependency electron-builder 26.18.0 (exact) for 
pm run pack (unpacked win-x64 build in release/, gitignored; no signing, no installer). Rationale: needed to verify the packaged app; sherpa-onnx and node-pty are asarUnpack'd. Verified: the voice worker loads sherpa-onnx from the packaged app.asar and transcribes a WAV; Orbyte.exe starts. Not verified: mic in the packaged app, installer, signing, auto-update.

## C2. Parakeet re-pass (accuracy)
Why: the streaming zipformer en-20M is too inaccurate on real speech, and Whisper small.en (first tried here) was slower and unpunctuated.
The user chose NVIDIA Parakeet TDT 0.6B v2. Change: the live text stays; when dictation stops, the worker re-transcribes the audio captured
in memory (never saved, capped at 5 minutes, 25 s pieces to bound memory) with Parakeet via the existing sherpa-onnx `OfflineRecognizer`
(`nemo_transducer`, 2 threads, no new dependency), and the result replaces the live text unless the user edited the box.
Whisper was removed rather than kept: keeping both would add a 375 MB download for no benefit (rule 15: impact is a larger one-time download, below).
Model: csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8 at revision 84b478d541cdbf0c296a7ab5f1e20a6f8f998114, huggingface.co only:
encoder.int8.onnx 652,282,309 B sha256 92a10bd9...ca8b; decoder.int8.onnx 7,257,753 B sha256 4d097bae...0f41;
joiner.int8.onnx 1,739,080 B sha256 77a29f3e...f428; tokens.txt 9,384 B sha256 ec182b70...497d (hashes of the first three are the Hugging Face LFS
values, all four matched after a real download; stored locally as `parakeet-*` because tokens.txt collides with the streaming model's).
Total download is now about 705 MB (streaming 44 MB + Parakeet 661 MB); the consent dialog shows it and the progress bar tracks it.
Users who already downloaded Whisper must download Parakeet; the old small.en files stay in the models folder, unused.
R24: Parakeet is loaded only after stop and the worker process exits when finished, freeing the memory.
Cross-check: OpenWhispr/openwhispr (MIT, confirmed via its LICENSE) uses the same four-file transducer set and sherpa `nemo_transducer`;
no code was copied.
Verified (real model, same ~6.6 s public-speech WAV, i5-11260H, 2 threads; plain Node, `OfflineRecognizer` only): Parakeet load 2.9 s, decode 0.65 s,
peak process RSS 834 MB: "After early nightfall the yellow lamps would light up, here and there, the squalid quarter of the brothels."
Whisper small.en: load 2.1 s, decode 3.2 s, peak 884 MB: same words, no punctuation. In the real worker (utility process) the whole stop-to-refined
sequence took 4.8 s and the process peaked at about 886 MB working set. Streaming text on the same clip ended "...the squalid quarter of the brafflels".
Long dictation (real worker in an Electron utility process; synthetic Windows-SAPI speech with technical words, joined; audio sent in 4096-sample chunks, stream drained before stop): 29 s: stop to text about 8 s; 177 s: 19.9 s, utility-process peak 1254 MB; 295 s: 31.1 s, peak 1369 MB. Beyond the 5-minute in-memory cap the worker skips the re-pass (it would cover only the first 5 minutes and replace all the live text), keeps the live transcript, and sends a `notice` shown in the composer. Synthetic clips (TTS, clean and with added noise) transcribed with correct casing/punctuation but missed some technical words ("Zod" came out "Z"/"Zid", "Vitest" came out "Vitas"/"VTAST", "diff" came out "div"): these are TTS voices, not real speech.
Packaged build (2026-11-16, `electron-builder --dir`, throw-away `--user-data-dir`, models pre-copied): getUserMedia works, status `ready`, and the real
Dictate button went mic -> worker -> partials -> final -> Parakeet `refined`. Audio was SAPI TTS played through the laptop speakers and re-captured by
its mic: "Open the TypeScript file and run npm install, then check the IPC handler for the preload bridge." (live text was poor, refined text exact).
Unverified: accuracy with a real human voice and room noise (needs a person at the mic).
Attribution: Parakeet TDT 0.6B v2 is (c) NVIDIA, licensed CC-BY-4.0 (https://creativecommons.org/licenses/by/4.0/); ONNX int8 conversion by
csukuangfj (sherpa-onnx). The models are downloaded, not redistributed with Orbyte.

### Model download progress
`voice:progress` (Zod `VoiceProgress`, throttled to ~100 ms) streams per-file and overall bytes from main; `voice:cancel` aborts the fetch and removes the `.part` file. The composer shows a determinate bar with percent and MB, Cancel, and an error with Retry. Consent dialog and streaming SHA-256 check are unchanged. Covered by unit tests with mocked fetch; not yet watched against a live ~705 MB download.
