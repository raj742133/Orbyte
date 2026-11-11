# Rationale: Claude Code provider and usage channel (rule 15)

## Change
1. New provider kind `claude-code` (`src/main/providers/claude-code.ts`) implementing the existing `ModelClient`. No parallel architecture: it plugs into `modelClientFor`, `createTaskRunner`, PatchEngine and ApprovalBroker.
2. New main-to-renderer push event `tasks:usage` (`UsageEvent`), allowlisted in the preload `EVENTS`.

## Why
- The user wants to switch the Assistant between Antigravity and Claude Code and see limits and context.
- The headless CLI (`claude -p --output-format stream-json`) was verified (docs/claude-code/CLAUDE_CODE_POC_RESULTS.md) to emit the needed events, so no private API or credential access is used.

## Security impact
- Runs are read-only: `--permission-mode plan`, `--allowedTools Read,Glob,Grep`; no bypass flags. File changes return as a JSON patch proposal and need Orbyte approval (diff approval does not authorize commands, rule 9).
- Orbyte never reads, stores or forwards the CLI login (R3, R19, R23). Sign-in is the CLI's own `claude auth login`.
- Child env drops `ELECTRON_*`, `ORBYTE_*`, `VITE_*`, `NODE_OPTIONS`. Output is untrusted and Zod/`extractTurn`-validated; `sk-ant-*` strings are redacted from errors.
- The CLI still applies the user's own Claude settings and hooks (disclosed in the provider notice).
- `tasks:usage` carries only numbers (percentages, token counts, reset times); the renderer stores the latest per CLI in `localStorage` (non-sensitive, try/catch wrapped).

## Dependencies
None added.

## Residual risks
- Event shapes follow Claude Code 2.1.251 and may change; the parser ignores unknown events and validates numbers.
- Antigravity exposes no limits, so its line shows last-run tokens only.
- Runs are read-only so no worktree isolation is needed yet; revisit if write access is ever granted.
