# Security policy

## Reporting a vulnerability

Please report security problems privately, not in a public issue: open the repository's **Security** tab and choose **Report a vulnerability**. Include the Orbyte version (Settings shows it), what you did, what happened, and what an attacker gains.

You will get an answer once the report has been read. A fix is released as a new version on the [Releases page](https://github.com/raj742133/Orbyte/releases), and the release notes credit you unless you ask otherwise.

## Supported versions

Only the latest release gets security fixes. Orbyte checks the installer it downloads against the SHA-256 GitHub publishes for it (from 0.1.7), so updating is the way to get a fix.

## What is in scope

- Anything that lets a model, a prompt, repository content, a skill, terminal output or a previewed page do something you did not approve: write files, run commands, reach the network or read secrets.
- The Rust backend, the installer and the update path.

The threat model, trust boundaries and the red-team findings with their tests are in [docs/SECURITY.md](docs/SECURITY.md).

## Out of scope

- The agent command-line tools themselves (Claude Code, Antigravity). Report those to Anthropic or Google.
- Malware already running as your Windows user: it can do what you can.
- A Git worktree is change isolation, not a sandbox; that is documented, not a vulnerability.
