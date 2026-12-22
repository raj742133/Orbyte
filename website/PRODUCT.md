# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

Astro, static output, deployed to Vercel, with React islands (@astrojs/react) for the React Bits components. Lives in `website/` inside the Orbyte repo.

## Users

Developers on Windows who already use, or are curious about, AI coding agents (Claude Code, Antigravity) and want to keep control of what an agent changes. They arrive from GitHub, a reel or a recommendation, and decide within seconds whether to download the installer.

## Product Purpose

Orbyte is a Windows desktop coding workspace (Tauri 2, Rust backend, React UI) with AI agents built in. An agent's edits come back as patches the user approves change by change; every run is recorded; previews run isolated. The site exists to get a visitor to understand that in seconds and download `Orbyte-Setup.exe`.

## Positioning

Your agents, your rules, one Windows workspace (headline chosen by the user; the control idea: nothing an agent writes lands until the user says so (every change is a patch to approve; Proof Mode shows the evidence)). Competitors lead with autonomy, speed and "build anything"; this is the opposite, trust and control. Orbyte drives the Claude Code and Antigravity CLIs on the user's own sign-in (it never sees credentials), approval is per change and per diff, and nothing else (commands, network, push) is authorised by approving a diff. A sibling of Drift (a macOS workspace for Claude Code) on Windows, with agent choice, a Flight Recorder, Missions in Git worktrees and an isolated Live Preview.

## Operating Context

Visitors read on desktop and phone (reel traffic is mostly phone). The product is a Windows 10/11 64-bit app installed with a per-user NSIS installer (no admin prompt), unsigned for now (SmartScreen warns: More info, Run anyway). Needs the WebView2 runtime (part of Windows 11). Updates are checked only when the user presses a button.

## Capabilities and Constraints

- Agents: Claude Code and Antigravity CLIs on the user's own sign-in. Codex and Hugging Face providers are planned, not working.
- Patch review: per-change checkboxes, Approve and Reject; files re-checked before writing; Auto mode is opt-in with Undo this run.
- Flight Recorder, Missions (each step an agent run in its own Git worktree), Proof Mode, project memory, skills from GitHub installed disabled.
- Editor (Monaco), terminal (ConPTY), Git, 27 built-in extensions, Live Preview with docked DevTools, Browser tab, Live Chrome, on-device voice (Parakeet via sherpa-onnx), Excalidraw boards, notes.
- Light, dark, system; eight accents; optional see-through window (Windows 11 acrylic).
- Windows only for now. Not code-signed. Licensed GPL-3.0-only (open source; you may say so and link the LICENSE). No pricing exists: do not claim "free" as a price.
- Runs use the plan or key the user's own Claude Code or Antigravity CLI is signed in with (the in-app provider notice says so); Orbyte never sees the sign-in.
- Release: v0.2.0 (eight colour themes, mission plans as editable steps, dev server links, board templates, first-use fixes), published 2026-12-22; v0.1.0 to v0.1.9 came earlier. `Orbyte-Setup.exe`, 31.1 MB, SHA-256 e88986df676cbfd02fc6877f53154375930de78defa7d39e905596fc70e8625e.

## Brand Commitments

Name "Orbyte". Logo: a planet with an orbit and a moon (blue #185bc5 on white tile; `rust/app/icons/icon.png`, `docs/images/banner.svg`). Redesign (binding, from the user): the first site was rejected for "looking just like the drift website" (white ground, gradient headline word, black pills, drifting dash ring, announcement bar). The new site must not resemble https://drift-ruddy.vercel.app/. The user requires components from React Bits (https://reactbits.dev), including a React Bits hero section that matches the theme. Voice: plain, direct, concrete; "Agents propose. You decide." The user may still send design reels to steer the look further.

## Evidence on Hand

Real screenshots of the running app in `docs/images/` (hero-dark, review-dark, preview-devtools, board-light, orbyte-agent-light, orbyte-settings-light, palette-dark, orbyte-extensions-dark), `tour.gif`, `themes.gif`, `banner.svg`. Facts: 488 Rust tests, 105 Playwright UI tests against the real app, installer tested (silent install, launch, uninstall). No testimonials, user counts, reviews or benchmarks exist: do not invent any. The agent reply shown in screenshots is staged on a demo shop project.

## Product Principles

1. The user decides; the agent proposes.
2. Show the real app, never mock-ups of features that do not exist.
3. Claim only what is verified; unknowns stay "not yet".
4. Plain words, Windows-first, no hype.
5. The primary action is always one click: Download for Windows.

## Accessibility & Inclusion

Reduced-motion respected; keyboard reachable; readable contrast; works at phone width (reels send phone traffic).
