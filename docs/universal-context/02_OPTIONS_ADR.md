# Orbyte Universal Context (OUC) — 2. Options and Architecture Decisions

**Status:** PLAN ONLY. Recommendations, not approvals. Evidence is in `01_INSPECTION_REPORT.md`.

## Part 1. Challenge answers

| # | Question | Answer |
|---|---|---|
| 1 | What does OUC solve that native instruction files do not? | Native files already carry static rules across tools: one hand-written `AGENTS.md`, plus `@AGENTS.md` in `CLAUDE.md`, reaches all three CLIs with no code. They do not carry what changed in the last task, what is in progress, which facts were approved by whom, or what a given run was actually given. OUC's value is that moving part: handoff, curated state, approval and provenance, budgets, visibility. The plan is built around that and does not re-implement static rules. |
| 2 | Durable context versus session history? | Durable: purpose, stack, architecture, constraints, approved decisions, current state. Session history: prompts, replies, diffs, tool events; these stay in the Flight Recorder. Handoff is a short derived view of recent recorder events, not stored knowledge. |
| 3 | Is one Markdown file enough? | For small projects, nearly. But one file mixes stable text with fast-changing state, so every state change touches the file holding the rules, and an append-only decision log bloats it. Two change rates justify a small split. |
| 4 | One file, modular Markdown, or structured store? | Modular Markdown, four files (ADR-1). A structured store rendered to Markdown creates two representations that drift, and users and CLIs will edit the Markdown anyway. |
| 5 | Same context to each CLI without unsupported behaviour? | For runs Orbyte launches: put it in the prompt Orbyte already builds. That uses only the documented headless prompt input each adapter already relies on. For runs outside Orbyte: a managed block in `AGENTS.md`, which Codex and Antigravity document as native and Claude Code documents as importable (ADR-2). |
| 6 | Updating after each prompt without a reliable hook? | Split the update. Handoff is computed from what Orbyte recorded, costs no model call and needs no hook. Durable memory changes only when the user asks ("Update project memory") or edits it. Nothing depends on a post-prompt hook (ADR-3). |
| 7 | CLI launched outside Orbyte? | It gets whatever is in the project files (the `AGENTS.md` block, from OUC-2). Orbyte sees nothing during the run. Afterwards Orbyte detects changed files and marks the state as possibly stale. This limit is stated in the UI, not hidden. |
| 8 | Keeping native files aligned without competing sources? | `.orbyte/context/` is the only source. The native block is a generated, bounded digest between markers with a recorded hash, regenerated only from the source. Text outside the markers belongs to the user and is never touched. |
| 9 | User manually edits a native file? | Outside the markers: nothing happens. Inside the markers: the block's hash no longer matches, Orbyte stops writing it and shows a diff with "Keep mine" or "Regenerate". |
| 10 | Two sessions update concurrently? | Every write goes through one main-process service with a per-project mutex and a compare-and-swap on the base hash. A proposal built on an older base expires and must be rebuilt, like `patch.expired` today. |
| 11 | Preventing wrong agent claims becoming permanent truth? | Model-written text enters durable memory only as a proposal that the user approves as a diff. Each decision entry carries source and status. Entries can be superseded, not silently rewritten. Handoff text from a model is quoted, labelled untrusted, capped and replaced by the next handoff. |
| 12 | Excluding secrets? | Redact before the diff is shown and again before write; never read `.env*` or credential paths into proposals; refuse links; user review is the last control. Pattern redaction has gaps and the plan says so. |
| 13 | Staying within token limits? | Per-file size budgets, a per-provider injection budget, a fixed priority order, and a visible report of anything dropped. Constraints are never dropped silently. |
| 14 | Inspect, approve, reject, edit, roll back? | A Project Memory panel: files, status, pending proposals with diffs, history with restore, and a per-run "Context sent" disclosure. |
| 15 | Crash recovery? | Writes are temp-file plus rename with an intent row written first; on start, an unfinished intent is finalised only if the file hash matches, otherwise discarded. Handoff is recomputed from the recorder, so nothing is lost if a run dies. |
| 16 | Mission Control with multiple agents? | Not designed in detail because Mission Control does not exist. Rule fixed now: workers get a read-only pinned context version and may only produce proposals; approvals are serial. Deferred to OUC-5. |
| 17 | Smallest valuable and safe MVP? | OUC-1: canonical store, approval panel, injection into Orbyte-launched runs, derived handoff for new chats and provider switches. No native file writes, no hooks, no extra model calls. |

## Part 2. Decisions

### ADR-1 Canonical memory shape
| Option | For | Against |
|---|---|---|
| A. Single `PROJECT_CONTEXT.md` | Simplest; one approval surface | Mixes stable rules with volatile state; decision log bloats it; every change conflicts in git |
| B. Eight files plus hashed manifest (original) | Fine-grained | Overlap between state, tasks and handoff; many approvals; hashed manifest conflicts on merge |
| **C. Four Markdown files plus a hash-free manifest (recommended)** | Splits by change rate; each file fits a budget; merge-friendly | Slightly more than one file |
| D. SQLite as canonical, Markdown rendered | Strong structure | Two representations; invisible to CLIs outside Orbyte unless rendered; manual edits fight the renderer |

**Recommendation: C.** `PROJECT.md` (purpose, stack, architecture, constraints), `DECISIONS.md` (append-only entries), `STATE.md` (current state, active work, open questions), plus `context-manifest.json`. A fourth file `local/HANDOFF.md` appears only in OUC-2. Split `PROJECT.md` into `ARCHITECTURE.md` and `CONSTRAINTS.md`, and add `INDEX.md`, only when `PROJECT.md` exceeds its budget (6,000 chars or 200 lines) on two consecutive approvals.

### ADR-2 How context reaches a CLI
| Option | For | Against |
|---|---|---|
| A. Generate whole native files per CLI | Each CLI loads natively | Overwrites user-owned files; three copies to keep aligned |
| B. Prompt injection only, for Orbyte-launched runs | No project writes; works today; Orbyte knows exactly what was sent | Nothing for CLIs launched outside Orbyte |
| C. Managed block in `AGENTS.md` only | One file covers Codex, Antigravity, and Claude via import | Native loading under headless mode unverified for Antigravity; duplicates injection |
| **D. B first, C added later as opt-in (recommended)** | MVP depends on no unverified behaviour; outside-Orbyte support added once probed | Some duplicated text when both are on |

**Recommendation: D.** Rejected: A. Duplication between B and C is accepted and measured in OUC-2; removing it per CLI needs verified loading rules for that CLI in headless mode.

### ADR-3 Who updates memory, and when
| Option | For | Against |
|---|---|---|
| A. Agents edit context files directly | No Orbyte work | Untrusted output becomes future instructions; already blocked by `isSensitivePath` |
| B. Automatic model summary after every prompt | "Automatic" memory | Extra model call per prompt (quota, latency); approval fatigue or, without approval, silent trust |
| **C. Derived handoff automatically; durable changes only by user edit or user-requested, model-drafted proposal with diff approval (recommended)** | No hidden cost; nothing untrusted becomes durable without a click | Durable memory goes stale if the user never updates it; mitigated by a staleness hint |
| D. Hooks on each CLI drive updates | Covers outside-Orbyte runs | Not guaranteed to fire; writes executable config into user CLI settings; three mechanisms to maintain |

**Recommendation: C.** D is deferred to OUC-4 and may be dropped.

### ADR-4 Where trust state lives
| Option | For | Against |
|---|---|---|
| A. Hashes and approval state in the committed manifest | Travels with the repo | Merge conflicts; a repo could ship "pre-approved" content, which defeats approval |
| **B. Approval state in Orbyte's SQLite, keyed by project id and content hash (recommended)** | A repository cannot approve itself; no merge conflicts; branch switches back to an approved hash stay trusted | Per machine: a fresh clone needs one review |

**Recommendation: B.**

### ADR-5 Project identity
| Option | For | Against |
|---|---|---|
| A. Keep path hash | No change | Breaks on move or rename |
| **B. UUID in `context-manifest.json`, mapped to path keys in SQLite (recommended)** | Survives moves; links old task history | Copies of a folder share an id; acceptable because trust is by content hash |

### ADR-6 Version history and rollback
| Option | For | Against |
|---|---|---|
| A. Rely on git | Free | Not every project is a repo; local-only files have no history |
| **B. Bounded approved snapshots in SQLite (last 20 per file, 64 KB each), git optional (recommended)** | Works everywhere; also supplies the "last approved" text when a file is changed outside Orbyte | Small storage cost |

### ADR-7 Relationship to the Flight Recorder
One viable design: recorder remains the event log; OUC stores only curated text and links to task ids; handoff is computed from recorder events. Copying events into context files was considered and rejected because it duplicates the log and leaks unreviewed model text into durable files.

## Part 3. Decisions that need the user
See `06_OPEN_QUESTIONS.md`: Q1 git tracking, Q2 MVP scope, Q3 approval policy, Q4 model-drafted updates, Q5 touching `AGENTS.md`/`CLAUDE.md`, Q6 Codex, Q7 hooks, Q8 blueprint amendment, Q9 live probes, Q10 retention, Q11 first set-up content.
