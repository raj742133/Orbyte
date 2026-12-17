# Contributing to Orbyte

Thanks for helping. Issues and pull requests are welcome; please read this first.

## Before you start

- **Bugs and ideas:** open an issue with the templates. For anything security-related, see [SECURITY.md](SECURITY.md).
- **Larger changes:** open an issue first, so we can agree on the approach before you write the code.
- **Licence:** the repository has no licence yet. Until one is chosen, contributions can't be accepted under clear terms, so larger pull requests may wait for that decision.

## How the code is split

- `rust/`: the Tauri 2 app and its crates. **Everything privileged happens here:** files, processes, network, credentials.
- `src/renderer`: the React UI. It has no Node or filesystem access and talks to Rust only over typed IPC channels.
- `src/shared`: the IPC contract (Zod schemas). A new channel goes in `src/shared/ipc/channels.ts`, `src/shared/ipc/contract.ts`, `rust/crates/orbyte-core/channels.json` and a Rust handler.
- Treat prompts, repository content, model output, terminal output and preview content as untrusted.

## Build and test

You need Node.js 24, Rust (stable, MSVC) and Windows 10 or 11.

```powershell
npm ci
bash rust/scripts/sherpa-libs.sh   # once
npm run typecheck
npm test                           # UI unit tests (Vitest)
npm run test:rust                  # backend tests
npm run test:e2e                   # builds, then drives the real app (Playwright)
```

A pull request should keep all of these passing and add tests for what it changes. Don't claim a test passed unless you ran it.

## Style

- Small, focused changes; match the code around you.
- Explain the reason for an architecture change or a new dependency in the pull request.
- User-facing text is plain English: say what happens, not what the code does.
