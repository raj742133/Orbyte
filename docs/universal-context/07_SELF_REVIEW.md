# Orbyte Universal Context (OUC) — 7. Self-Review Record

**Status:** PLAN ONLY. **Plan state: READY FOR USER APPROVAL.** This is not implementation approval; only the user can give that.

Five passes were run against the original plan and then against documents 01 to 06. Finding IDs are local to this file (AR architecture, SE security, RE reliability, UX product, FE feasibility, CO consistency). "Where" names the document section that carries the correction.

## Pass 1. Architecture
| ID | Sev | Issue | Evidence | Failure mode | Correction | Where |
|---|---|---|---|---|---|---|
| AR1 | High | Hashes and approval state in a tracked manifest | Original plan; git merge behaviour | Merge conflicts on every change; a repo can ship itself "approved" | Hash-free manifest; approval state in Orbyte's SQLite | 02 ADR-4; 03 §4 |
| AR2 | Medium | Eight context files with overlapping purposes | Original plan | Many approvals, drift between state, tasks and handoff | Three Markdown files plus manifest; split rule tied to a size budget | 02 ADR-1 |
| AR3 | High | Project identity is a hash of the folder path | `tasks.ts:58` | Moving or renaming the folder orphans memory and history | UUID in manifest mapped to path keys | 02 ADR-5 |
| AR4 | Medium | Prompt injection and the `AGENTS.md` block can both reach one run | Claude Code loads project files in act mode (`claude-code.ts:112-127`) | Duplicate text, higher cost | Accepted for OUC-2, measured; de-duplicate only per verified target | 02 ADR-2; 04 risks |
| AR5 | Medium | Routing memory writes through the model patch path | `runtime.ts:24-36` treats `.orbyte*` as sensitive | Mixed responsibilities; model ops could target memory | Dedicated ContextService; model path keeps refusing | 03 §6 |
| AR6 | Medium | A second roadmap would compete with the blueprint | Project `CLAUDE.md` | Two specifications | Phases named OUC-n; merged into the blueprint on approval | 04 header; 06 Q8 |

## Pass 2. Security
| ID | Sev | Issue | Evidence | Failure mode | Correction | Where |
|---|---|---|---|---|---|---|
| SE1 | Critical | Model-written memory persisted automatically | Original "update after each prompt" | A single injected reply becomes instructions for every later tool | Proposals only; diff approval; no automatic durable writes | 02 ADR-3; 03 §5 |
| SE2 | High | Files changed outside Orbyte injected as trusted | Files live in the workspace | Hostile clone or tool edit steers the next run | Approved-hash check; last approved snapshot used; run flagged | 03 §5, §7 |
| SE3 | High | Overwriting or spoofing inside `AGENTS.md` | User-owned file | Lost user text; forged markers redirect writes | Single well-formed pair plus hash rule; otherwise conflict; diff approval | 03 §6 |
| SE4 | High | Secrets written into tracked files | Redactor is pattern-based (`redact.ts`) | Credential pushed to a remote | Redact before diff and write; never read credential paths; warning when redaction changed text; residual gap stated | 03 §9 |
| SE5 | High | Hooks are executable configuration | Official hook docs; Antigravity has no documented trust gate | Persistent code execution path | No hooks before OUC-4; user-level only; may be dropped | 04 OUC-4; 06 Q7 |
| SE6 | High | Link or junction inside `.orbyte/context/` | `fs-policy.ts:92-99` strict rule exists for writes | `.env` content pulled into a prompt | Strict rule applied to reads too | 03 §9 |
| SE7 | Medium | Context text claiming authority | Brief §2 | Model persuaded to skip approvals | Authorisation stays in main; envelope labels context as data | 03 §5 T1 |
| SE8 | Medium | Cross-project leakage | Recorder task list is global | Project A's handoff in project B's prompt | Filter by projectId and open root | 03 §8 |

## Pass 3. Reliability
| ID | Sev | Issue | Evidence | Failure mode | Correction | Where |
|---|---|---|---|---|---|---|
| RE1 | High | Crash between file write and approval record | Two stores | File and trust state disagree | Intent row first; finalise only on hash match; otherwise the file shows as changed-outside | 03 §10 |
| RE2 | Medium | Handoff lost if a run dies | Runs can be killed | No handoff for the next tool | Handoff computed from the recorder on demand | 03 §7 |
| RE3 | Medium | Duplicate updates after retry | UI retries | Two identical proposals | Proposal id derived from base hash and content | 03 §7; test UT5 |
| RE4 | Medium | CLI behaviour changes between versions | Compatibility matrix already stale (01 M4) | Projection silently stops working | `verified` record per target; unverified means disabled; injection remains | 03 §6 |
| RE5 | Medium | Concurrent approvals | Two windows or agents | Lost update | Mutex, compare-and-swap, expiry | 02 Part 1 #10; tests C1 to C3 |
| RE6 | Low | Rollback of memory | No git in some projects | No way back | Bounded snapshots, restore as proposal | 02 ADR-6 |

## Pass 4. Product and UX
| ID | Sev | Issue | Evidence | Failure mode | Correction | Where |
|---|---|---|---|---|---|---|
| UX1 | High | Approval on every prompt | Original plan | Users approve blindly or disable the feature | Handoff needs no approval; durable updates are user-initiated; no modals | 03 §3, §7 |
| UX2 | Medium | User cannot tell what the model was given | No such view today | Mistrust, hard debugging | "Context sent" disclosure per run | 03 §3 |
| UX3 | Medium | Empty memory on first use | New feature | Feature looks useless | Offer existing instruction files as a starting proposal | 06 Q11 |
| UX4 | Medium | Too much in the first release | Six capability areas | Slow, risky first release | MVP is OUC-1 only | 04 |

## Pass 5. Adversarial feasibility
| ID | Sev | Issue | Evidence | Failure mode | Correction | Where |
|---|---|---|---|---|---|---|
| FE1 | High | "No context loss" cannot be guaranteed | Models may ignore context; outside runs are unobserved | Over-promise | Promise reworded; limits shown in the UI | 03 §1 |
| FE2 | High | Antigravity headless rule loading and all Codex behaviour are unverified | 01 U1, U5 | Plan built on guesses | OUC-1 depends on neither; targets disabled until probed | 03 §6, §12 |
| FE3 | Medium | Is it useful without post-prompt capture? | No hook needed for recorder-derived handoff | — | Yes: provider switch and new chat are covered | 02 Part 1 #6 |
| FE4 | Medium | A hand-written `AGENTS.md` plus `@AGENTS.md` already shares static rules | Official docs | Rebuilding what exists | OUC focuses on handoff, state, approval, visibility | 02 Part 1 #1 |
| FE5 | Medium | Antigravity prompt is a command-line argument capped at 24,000 chars | `agent-cli.ts:153-163` | Digest crowds out the user's prompt | 6,000-char digest budget for that provider | 03 §7 |

## Consistency pass (spec, roadmap, test plan)
| ID | Sev | Issue | Correction |
|---|---|---|---|
| CO1 | Medium | Unit-test IDs U1 to U8 collided with unknowns U1 to U6 used in 01, 03 and 04 | Unit tests renamed UT1 to UT8 |
| CO2 | Low | 02 Part 3 listed Q1 to Q10; 06 has Q11 | 02 updated |
| CO3 | Low | "Work happened outside Orbyte" notice is OUC-2 in the roadmap but its test K3 was unphased | K3 marked OUC-2; OUC-1 exit now names K2 and K4 |
| CO4 | Low | Test plan cited `context.*` events and channels | Checked against 03 §6 and §8: same names |

## Result
- Unresolved Critical: 0. Unresolved High: 0. Each is corrected in the plan or carried as a stated limit.
- Known contradictions between 03, 04 and 05: none after CO1 to CO4.
- Carried limits, not defects: unknowns U1 to U6 (01); pattern redaction gaps; outside-Orbyte CLIs read unreviewed files; no guarantee a model follows context; Codex untested.

## Readiness checklist (brief §8)
| Criterion | State |
|---|---|
| Repository state inspected and separated from plans | Done (01) |
| CLI claims verified or marked unknown | Done; URLs to be re-dated at OUC-0 |
| Canonical source and adapter behaviour unambiguous | Done (03 §4, §6) |
| Post-prompt fallback for every supported CLI | Done (03 §7) |
| User edits cannot be silently overwritten | Done (03 §5, §6) |
| Agent claims cannot silently become trusted | Done (03 §5) |
