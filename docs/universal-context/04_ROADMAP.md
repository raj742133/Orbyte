# Orbyte Universal Context (OUC) — 4. Implementation Roadmap

**Status:** PLAN ONLY. No phase may start without the user's explicit instruction to begin implementation. Phases are named OUC-0 to OUC-5 to avoid collision with blueprint phases 0 to 10. This roadmap is a proposal; on approval it becomes a blueprint amendment (Q8), not a second roadmap.

**MVP = OUC-1.**

| Phase | Scope | Not in scope | Entry | Exit (acceptance) | Rollback |
|---|---|---|---|---|---|
| **OUC-0 Gates** | Change-control entry in `docs/CHANGELOG-DECISIONS.md`; blueprint amendment text; user answers to `06_OPEN_QUESTIONS.md`; re-open and date official doc URLs; resolve U6 by reading the event schema; optional live probes for U1 and U2 in a throwaway folder outside the repo (needs Q9) | Application code | User says to begin implementation | Decisions recorded; unknowns resolved or explicitly carried as limits; test plan confirmed | Nothing to roll back |
| **OUC-1 MVP: canonical store and injection** | ContextService; migration v6; `context:*` IPC; Project Memory panel (set up, view, edit, diff approve/reject, history, restore, disable, delete); injection for Claude Code and Antigravity runs; derived handoff for new chats and provider switches; "Context sent" disclosure; recorder events; changed-outside detection at run start | Writing `AGENTS.md`/`CLAUDE.md`; hooks; model-drafted updates; inbox; Codex | OUC-0 exit | All OUC-1 tests in `05_TEST_PLAN.md` pass with inspected output; a new chat on provider B, after work on provider A and an app restart, receives the approved digest and handoff (shown in "Context sent"); no file outside `.orbyte/context/` written; before-run overhead measured | Feature flag off; files left in place; migration v6 is additive |
| **OUC-2 Projection** | Managed block in root `AGENTS.md`; optional `@AGENTS.md` line proposal for `CLAUDE.md`; `local/HANDOFF.md`; conflict handling; "Work happened outside Orbyte" notice | Hooks; per-CLI de-duplication | OUC-1 exit; Q5 yes; U1/U2 probed for each enabled target | Manual-edit and marker tests pass; block within 8,000 chars; user text outside markers byte-identical after every operation; at least one target verified live or the target stays disabled | Remove block via approved diff; disable projection |
| **OUC-3 Assisted updates** | "Update project memory" model draft as proposal; staleness chip; `local/INBOX.md` ingestion as proposals | Automatic drafts | OUC-1 exit; Q4 yes | Injection and secret tests pass against hostile drafts; cost shown before the call; automatic drafts are spaced, skipped when one is pending, and never applied without approval | Disable the action |
| **OUC-4 Outside-Orbyte lifecycle (optional)** | User-level hook or `notify` installation per CLI, each behind explicit approval | Project-level hook files | OUC-2 exit; Q7 yes; hook behaviour verified per CLI version | Hook failure never blocks the CLI; uninstall restores the prior config exactly | Uninstall |
| **OUC-5 Multi-agent** | Pinned read-only context per worker; proposals merged serially | Anything before Mission Control exists | Blueprint Phase 9 pilot accepted | Concurrency tests pass with two workers | Fall back to single-agent rules |

## Dependencies
- OUC-1 depends only on code that exists: seed injection seam, recorder, atomic write, path policy, redactor, approval card, IPC router.
- OUC-2 depends on resolving U1 and U2 per target. Codex stays disabled until Codex is installed and probed (Q6).
- OUC-5 depends on Mission Control (pilot code exists as of 2026-11-18; design in `08_OUC5_DESIGN.md`).
- A Codex adapter is blueprint Phase 7 work and is not part of this roadmap.

## Risks by phase
| Phase | Main risk | Mitigation |
|---|---|---|
| OUC-1 | Approval friction makes users ignore memory | Handoff needs no approval; durable edits are user-initiated; one-click "Accept" for outside changes with diff |
| OUC-1 | Antigravity prompt budget exhausted | Lower digest budget; visible dropped parts |
| OUC-2 | Damaging a user-owned file | Marker rule, hash check, diff approval, byte-identity tests |
| OUC-2 | Duplicate context raises cost | Measure; de-duplicate only for verified targets |
| OUC-3 | Poisoned draft approved by a hurried user | Draft labelled with source; redaction; highlighted instruction-like lines; no bulk approve |
| OUC-4 | Hook becomes an execution path | User-level only, fixed command, may be cancelled entirely |

## Test gates
Each phase runs its own tests plus affected regressions (seed tests, IPC fuzz, path policy, import boundaries, redaction), per project rule 12. Known unstable tests (`pty.test.ts` kill, one 8.3 path-policy case) are reported, not counted as OUC regressions unless OUC touches that code.

## Live memory (added)
- After every CLI run (non-mission), Orbyte refreshes local/HANDOFF.md and writes one bounded, Orbyte-observed line into the Orbyte-owned block of approved STATE.md (source `observed`, no approval click). Model text still needs approval. Skipped if STATE.md was edited outside Orbyte. Tests: tests/integration/context-live.test.ts. Not verified with a real CLI switch.

## Imported-file drift (added)
- Orbyte memory is the master; it projects outward to AGENTS.md and the `@AGENTS.md` line in CLAUDE.md (already built). Seeding now records a hash marker for the imported CLAUDE.md/AGENTS.md. If the user later edits that file (Orbyte's own block and import line are ignored), the Memory panel shows a notice and "Review changes" creates a PROJECT.md proposal (source `external`) to approve. Never auto-applied. Seeds made before this change have no marker and never report drift. Test: tests/integration/context-live.test.ts.
