# Orbyte Universal Context (OUC) — 6. Open Questions for the User

**Status:** PLAN ONLY. Answering these does not authorise implementation; only an explicit instruction to start implementation does.

**User answer (chat, 2026-11-17): "Accept recommendations".** Q1–Q11 are resolved as the Recommendation column states. This is a planning decision only. The plan stays **READY FOR USER APPROVAL** and implementation stays locked until the user explicitly says to start it. Q9 (live probes) is consent for OUC-0 only and will be re-confirmed with the exact commands before anything runs.

| # | Decision | Options | Recommendation | Why it matters |
|---|---|---|---|---|
| Q1 | Should project memory be committed to git? | (a) `PROJECT.md`, `DECISIONS.md`, `STATE.md` tracked; `local/` untracked. (b) Everything untracked. (c) Ask per project. | (a), with a per-project switch | Tracked files travel with the repo and get git history, but anything written there can end up on a remote. |
| Q2 | Is OUC-1 the right MVP? It covers runs launched from Orbyte only and writes nothing outside `.orbyte/context/`. | (a) OUC-1 only. (b) OUC-1 plus the `AGENTS.md` block. | (a) | (b) depends on CLI behaviour that is not verified yet and touches user-owned files. |
| Q3 | Approval policy | (a) Handoff automatic; every durable change approved as a diff. (b) Also auto-approve Orbyte-observed facts into `STATE.md`. (c) Auto-approve model drafts. | (a). Never (c). | (c) lets untrusted model text become instructions for every later tool. |
| Q4 | Model-drafted memory updates (OUC-3) spend one model turn of your CLI quota each. | (a) Only when you click. (b) Suggested after large tasks, still one click. (c) Automatic. | (a), with the quiet chip from (b) | Cost and noise. | **Answered 2026-11-18: (c) automatic.**
| Q5 | May Orbyte add a marked block to your project's `AGENTS.md`, and propose one `@AGENTS.md` line in `CLAUDE.md`, each shown as a diff first? | (a) Yes, opt-in per project. (b) Never; injection only. | (a), in OUC-2 | It is the only way tools started outside Orbyte see the context. This repository's own `CLAUDE.md` would get that one-line proposal. |
| Q6 | Codex | (a) Keep Codex as a documentation-only target until it is installed and an adapter exists. (b) Install Codex now for probes. | (a) | No adapter exists and Codex is not installed; installing is your call. |
| Q7 | Hooks for outside-Orbyte sessions (OUC-4) | (a) Defer and decide after OUC-2. (b) Drop. (c) Plan now. | (a) | Hooks write executable configuration into your CLI settings and are not guaranteed to fire. |
| Q8 | Where the approved plan lives | (a) On implementation approval, add an OUC section to `Orbyte_BUILD_BLUEPRINT.md` plus a `CHANGELOG-DECISIONS.md` entry, keeping these documents as the detailed rationale. (b) Keep it only in `docs/universal-context/`. | (a) | Project rules name the blueprint as the single specification. |
| Q9 | Live probes in OUC-0: start real Claude Code and Antigravity in a throwaway folder outside the repo to observe whether they load `AGENTS.md` and imports in headless mode. Uses a few turns of quota. | (a) Allow. (b) Skip and keep those targets disabled. | (a) | Resolves the unknowns that gate OUC-2. |
| Q10 | Retention | (a) 20 versions per file, decided proposals 90 days. (b) Other numbers. (c) Keep everything. | (a) | Bounded storage; the Flight Recorder itself has no retention rule today. |
| Q11 | First set-up content | (a) Empty templates you fill in. (b) Offer existing `AGENTS.md`/`CLAUDE.md`/README text as a starting proposal. (c) Model-drafted first version. | (b), with (c) available on click | (c) costs quota and still needs review. |
