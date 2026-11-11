# Phase 5 — bounded autonomy: rationale and impact

Rule 15 note. Source of truth stays `Orbyte_BUILD_BLUEPRINT.md` §16 (exit gate: budgets, cancellation, checkpoints, adversarial permission tests).

## Decision
A chat can opt in to **Autonomous** per run. In that mode the runtime applies file patches without a click each, under hard limits. Default stays approval-first.

## Boundaries (unchanged by autonomy)
- The switch comes only from the renderer's `tasks:run` request (`autonomous: true`). Model output is parsed by the strict `ModelTurn` schema, so it cannot carry or flip it.
- Autonomy covers file patches only, through the same patch engine and workspace path policy. Commands, network, credentials and publishing are never auto-approved (CLAUDE.md rule 9).
- Sensitive paths always need a click even in autonomous mode: `.git/`, `.env*`, `.npmrc`, `.github/`, `.vscode/`, `package.json`, lockfiles, `.orbyte*`. They can run code or change trust when touched.

## Budgets (defaults, conservative)
20 steps, 10 auto-applied patches, 10 distinct files, 10 minutes. When a budget is reached the run does not fail: remaining patches fall back to the normal approval prompt, so the user decides. Every auto-approval is recorded (`approval.granted`, payload `auto: true`).

## Checkpoints and undo
The engine keeps each applied patch's prior content. `tasks:undo` reverts a chat's applied patches newest-first, refusing any file whose current content no longer matches what the agent wrote (so user edits made since are never overwritten). Created files are removed through the workspace's trash-based remove. Checkpoints live in memory: they are lost on app restart (residual risk, documented; the Flight Recorder still holds the diffs).

## Impact
New IPC channel `tasks:undo` (write permission, blocked in safe mode). Optional `autonomous` field on `tasks:run`. No new dependencies. Cancel is unchanged and is also checked between patches.
