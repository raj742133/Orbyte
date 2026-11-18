# OUC-5 Multi-agent context: design proposal

**Status:** PROPOSAL for user approval. No code written. Entry gate (Phase 9 pilot accepted) was confirmed by the user in chat on 2026-11-18.

## What exists today (verified in source)
- Mission workers run through a task runner opened on the **worktree** (`openWorktree`), so `tasks.ts` calls `deps.context(ws)` with the worktree as `ws`.
- `buildInjection` reads `.orbyte/context/*` from whatever `ws` it is given and checks each file's hash against the approved list.
- Consequences for a worker in a worktree:
  1. It only sees context files that are **committed** in the branch HEAD (Q1 option a). Untracked or uncommitted memory is simply absent, so workers silently get no context.
  2. If present, it is the committed copy, which may be older or newer than what the user approved.
  3. `ensureProject(projectId, ws.root)` may register the **worktree path** as a project root (needs checking; likely an unwanted side effect).
  4. Each worker builds its own digest at its own start time, so two workers can receive different versions.
  5. A worker can write `.orbyte/context/*` in its worktree and the merge could carry it into the primary, bypassing the diff-approval rule.

## Proposal
1. **Pin once per mission.** At mission start the service calls `buildInjection` on the **primary** workspace and stores the result (text, per-file sha256, flags) in memory and in the persisted mission file. Every worker receives exactly that text. Same version for all, regardless of start time or retries.
2. **Inject, do not read.** Task start gets an optional `pinnedContext` (text and parts). When set, `tasks.ts` uses it instead of calling `deps.context(ws)`, so nothing reads or registers the worktree. It is still recorded as `context.supplied`, marked `pinned: true` with the mission id.
3. **Read-only for workers.** `.orbyte/context/**` is a reserved path: a worker change there fails the step, exactly like an out-of-owned-path change, even if the plan lists it as owned. (`AGENTS.md`/`CLAUDE.md` are not reserved; they follow normal ownership.) Workers cannot change memory; only the user can, through the existing proposal and diff-approval flow.
4. **Proposals are serial.** A worker that wants memory changed ends its report with notes; the user creates a proposal from the review screen. Proposals already approve one at a time, so no new queue is needed. Out of scope for this phase: any automatic worker-to-proposal path.
5. **Staleness.** If approved memory changes while a mission runs, the mission keeps the pinned version. The panel shows "Memory pinned at <time>; newer version approved since" so the user can restart a step if it matters.
6. **Blocked memory.** If the constraints cannot fit (`inj.blocked`), the mission does not start, same as a single run.

## Files touched (proposed)
`src/main/mission/service.ts` (pin and pass), `src/main/agent/tasks.ts` (accept `pinnedContext`), `src/main/mission/service.ts` merge filter (exclude paths), `src/shared/schemas/mission.ts` (pinned summary, optional), `MissionPanel.tsx` (one line of status). No new dependency, no migration (pinned summary lives in the mission JSON).

## Tests (acceptance: "concurrency tests pass with two workers")
- C4: two workers both receive the identical pinned text, even when memory is approved between their starts.
- A worker that writes `.orbyte/context/STATE.md` fails its step; primary memory files and approved hashes are unchanged.
- Worktree path is never registered as a project.
- Untracked memory in the primary still reaches workers (the case that fails today).
- Real Claude Code, two workers, codeword in `PROJECT.md`: both report it (extends `real-context.manual.ts`).
- Regression: single-agent injection tests, mission tests, IPC fuzz, path policy.

## Risks and rollback
- Larger prompt per worker (same digest budget as a single run; measured before and after).
- Rollback: if `pinnedContext` is absent, `tasks.ts` behaves exactly as today.

## Open decision for you
Should workers get memory at all by default? Recommendation: yes, read-only and pinned, with a per-mission "no project memory" switch in the plan JSON (`context: false`) for isolated tasks.
