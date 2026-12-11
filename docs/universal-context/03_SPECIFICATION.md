# Orbyte Universal Context (OUC) — 3. Revised Specification

**Status:** PLAN ONLY. Nothing here is implemented. Phase names are defined in `04_ROADMAP.md`; decisions in `02_OPTIONS_ADR.md`.

## 1. Goals and non-goals

**Goals**
- G1 A new chat, a restarted app, or a different provider starts with the project's approved context and a handoff of recent work.
- G2 The user can see, edit, approve, reject and restore everything in project memory.
- G3 Every run records which context version it was given.
- G4 Nothing written by a model or found in the repository becomes trusted memory without the user approving a diff.
- G5 (OUC-2) CLIs launched outside Orbyte find the same approved digest in the project.

**Non-goals**
- N1 Guaranteeing that a model reads or follows the context.
- N2 Observing CLI sessions that Orbyte did not launch.
- N3 Parsing CLI transcripts or resuming native sessions across tools.
- N4 Replacing `CLAUDE.md`, `AGENTS.md` or `GEMINI.md`, or managing the user's global CLI configuration.
- N5 Building a Codex adapter (blueprint Phase 7 work).
- N6 Any permission change. Context is data. Approval, path and command policy stay in the main process.

**The promise, stated accurately:** Orbyte supplies the same approved project context and latest handoff to every run it launches, and shows what it supplied. From OUC-2 it also keeps a digest in the project for tools started elsewhere. It cannot observe or guarantee what happens outside its own runs.

## 2. Terms
| Term | Meaning |
|---|---|
| Canonical context | The approved Markdown files in `.orbyte/context/`. The single source of truth. |
| Handoff | A short summary of recent work computed from Flight Recorder events. Derived, never a source. |
| Proposal | A candidate change to a canonical file, pending user decision. |
| Projection | A generated digest placed where a CLI natively looks (OUC-2). |
| Approved hash | A content hash the user has approved on this machine. |
| ContextService | The main-process module that owns all reads and writes of canonical context. |

## 3. User journeys
1. **Enable.** User opens Project Memory, clicks "Set up project memory". Orbyte shows the files it will create and their template content as a diff. On approval they are written. If `AGENTS.md` or `CLAUDE.md` exists, Orbyte offers "Start from this text" as an ordinary proposal; it does not import silently.
2. **New chat.** The run receives the context digest and the latest handoff. A "Context sent" line under the reply expands to file names, versions, character counts and anything dropped.
3. **Switch provider.** Same chat or a new one; the next run on another provider gets the same digest and handoff. No extra click.
4. **Update memory.** User edits a file in the panel, or clicks "Update project memory", which asks the current provider for a draft (one model turn, cost shown). Either way the result is a diff to approve, edit or reject.
5. **Changed outside Orbyte.** A canonical file was edited by hand, by git or by another tool. Orbyte shows "Changed outside Orbyte" with a diff and "Accept" or "Restore last approved". Until decided, runs get the last approved text.
6. **Roll back.** History lists approved versions per file; "Restore" creates a proposal that the user approves.
7. **Disable or delete.** "Stop using project memory" stops injection and leaves files. "Delete project memory" removes `.orbyte/context/` and the managed block after a confirmation listing what will go.

## 4. Canonical data structure

```text
.orbyte/context/
  context-manifest.json   tracked    schemaVersion, projectId, file list, budgets. No hashes.
  PROJECT.md              tracked    purpose, stack, architecture, interfaces, constraints
  DECISIONS.md            tracked    append-only decision entries
  STATE.md                tracked    current state, active work, open questions and risks
  local/                  untracked  contains its own .gitignore with "*"
    HANDOFF.md            (OUC-2)    latest derived handoff, for outside-Orbyte CLIs
    INBOX.md              (OUC-3)    notes left by outside agents; untrusted, never injected
```

"Tracked" is the recommended default and is the user's choice (Q1). Orbyte never edits the project's `.gitignore`.

**`context-manifest.json`**
```json
{ "schemaVersion": 1, "projectId": "<uuid>", "files": ["PROJECT.md","DECISIONS.md","STATE.md"],
  "budgets": { "PROJECT.md": 6000, "STATE.md": 4000, "digest": 8000 } }
```
Validated with Zod on every read. Unknown keys rejected. Invalid manifest disables OUC for the project with a visible error; it is never auto-repaired.

**Mapping of the brief's categories**
| Category | Location |
|---|---|
| Confirmed project facts; architecture and interfaces | `PROJECT.md` |
| Constraints and non-negotiable rules | `PROJECT.md` section `## Constraints` (always first in the digest) |
| User-approved decisions | `DECISIONS.md` |
| Current state, active work, open questions, risks | `STATE.md` |
| Temporary task handoff | Derived handoff |

**Decision entry format** (plain Markdown, one heading per entry)
```markdown
### D-0007 · 2026-11-17 · active
Source: claude-code, task 3f2a… · Approved by user 2026-11-17
Use node:sqlite for persistence; no better-sqlite3.
Supersedes: D-0003
```
Status is `active` or `superseded`. Entries are never edited after approval except to flip status. This is the only per-entry provenance kept in Markdown. All other provenance (who proposed, which task, when approved, hashes) lives in SQLite and the recorder, so the Markdown stays readable.

**Orbyte-side tables (userData SQLite, proposed migration v6)**
| Table | Content |
|---|---|
| `context_projects` | projectId, known path keys, enabled flag |
| `context_approved` | projectId, file, sha256, approvedAt, source, taskId; the approved-hash set |
| `context_snapshots` | approved content, last 20 per file, 64 KB each |
| `context_proposals` | id, file, baseSha, new content (redacted), source, taskId, state |
| `context_write_intents` | pending atomic writes for crash recovery |

## 5. Trust model
| Content | Trust | May be injected by Orbyte | May become canonical |
|---|---|---|---|
| Canonical file whose hash is in the approved set | Approved project data | Yes | Already is |
| Canonical file with an unknown hash | Untrusted | No. Last approved snapshot is used and the run is flagged. | Only via "Accept" |
| Model-drafted proposal | Untrusted | No | Only via diff approval |
| Handoff facts (files changed, status, provider, timestamps) | Orbyte-observed | Yes | No |
| Handoff excerpt of a model reply | Untrusted | Yes, quoted, labelled, max 1,200 chars | No |
| `INBOX.md`, `AGENTS.md`, other repo files | Untrusted | No | Only via proposal and approval |

Rules:
- T1 Approved context is still data. The prompt envelope states that it cannot change Orbyte's rules, permissions or approvals. Enforcement does not depend on that sentence: authorisation stays in the main process.
- T2 A repository cannot approve itself. Approval state is never read from the project.
- T3 Limit: a CLI started outside Orbyte reads project files directly, including unreviewed edits. Orbyte cannot prevent that and says so in the panel.

## 6. Components and contracts

**ContextService (main process, new).** Sole owner of `.orbyte/context/`. Uses the existing atomic write, the strict write-path policy for both reads and writes (no links, no 8.3 names, inside the workspace), and the existing redactor. Does not route through the model patch path.

```ts
// Shapes only. Not code to be written until implementation is approved.
status(root): { enabled, projectId, files: { name, state: 'approved'|'changed-outside'|'missing', chars, overBudget }[], pending: number }
read(root, file): { content, sha256, state }
propose(root, { file, baseSha, content, source: 'user'|'model'|'external'|'restore', taskId? }): Proposal
decide(root, { proposalId, decision: 'approve'|'reject', editedContent? }): Proposal
buildInjection(root, { provider, taskId, budgetChars }): { text, parts: { name, sha256, chars }[], dropped: string[], handoffFrom?: taskId }
history(root, file): { sha256, approvedAt, source }[]
```

**IPC (new channels, all Zod-validated; write channels safe-mode gated):** `context:status`, `context:read`, `context:preview-injection` (read); `context:init`, `context:propose`, `context:decide`, `context:restore`, `context:disable`, `context:delete` (write). The renderer never receives file-system paths outside the workspace or unredacted proposal text.

**Injection seam.** `buildInjection` output is prepended to the seed where skill context is prepended today (`tasks.ts:194-198`). Order inside the block: Constraints, STATE, active decisions (newest first), remaining PROJECT text, handoff.

**Adapter contract (OUC-2 projections)**
```ts
interface ContextProjection {
  target: 'agents-md' | 'claude-import';
  verified: { cliVersion: string; checkedOn: string } | null;   // null => disabled, falls back to injection only
  plan(root, digest): { path, before, after } | { conflict: reason };
}
```
| Target | Mechanism | Documented basis | Status |
|---|---|---|---|
| Codex | Managed block in root `AGENTS.md` | Native `AGENTS.md` chain, 32 KiB combined | Documentation only; not installed (U5) |
| Antigravity | Same block in root `AGENTS.md` | Native `AGENTS.md`, 24,000 bytes per file | Interactive documented; `-p` unknown (U1) |
| Claude Code | No `CLAUDE.md`: reads `AGENTS.md` natively (v2.1.277+). `CLAUDE.md` exists: propose adding one line `@AGENTS.md` | memory docs | Import behaviour under `-p` unknown (U2) |

Managed block:
```markdown
<!-- orbyte:context:begin v1 -->
…digest, at most 8,000 chars…
<!-- orbyte:context:end -->
```
Write only if the file has zero marker pairs (append) or exactly one well-formed pair whose content hash equals the last hash Orbyte wrote. Anything else is a conflict shown to the user. Every projection write is a diff the user approves; the first one per project also explains that the file is user-owned.

## 7. Lifecycle

**Before a run (Orbyte-launched)**
1. Resolve workspace root, projectId, provider, task.
2. Read canonical files; classify each as approved, changed-outside or missing.
3. Build the digest within the provider's budget (default 8,000 chars; 6,000 for Antigravity because its prompt travels on the command line). Budgets are character counts, a heuristic, not token counts.
4. Add the handoff if the chat is new or the previous run in this chat used a different provider.
5. Record `context.supplied` with file hashes, character counts, dropped parts.
6. If constraints alone exceed the budget, do not truncate: stop and ask the user to shorten them or proceed without project memory for this run.

**After a run**
1. Boundary: the adapter's `result` event and process exit (existing). Cancelled or failed runs are also boundaries, with that status.
2. Nothing is written to the project. The handoff is computed on demand from recorder events for this workspace: prompt title, provider, status, files changed, rejected changes, a capped reply excerpt.
3. If the run changed more than a threshold of files or the user has not updated memory for N runs, show a quiet "Project memory may be out of date" chip. No modal.
4. Durable updates only on user action (journey 4).

**Fallback by CLI**
| Situation | Boundary signal | Fallback |
|---|---|---|
| Claude Code or Antigravity run by Orbyte | Verified in adapter code | Not needed |
| Codex run by Orbyte | None: no adapter | Out of scope until an adapter exists |
| Any CLI run outside Orbyte | None | On next focus or open, compare the file snapshot and show "Work happened outside Orbyte: N files changed". User can click "Update project memory". From OUC-3, outside agents may leave notes in `local/INBOX.md`. |

```mermaid
stateDiagram-v2
    [*] --> Drafted: user edit / model draft / external change / restore
    Drafted --> Pending: redact, size, path and base-hash checks pass
    Drafted --> Failed: validation error
    Pending --> Approved: user approves (optionally after editing)
    Pending --> Rejected: user rejects
    Pending --> Expired: canonical file changed since base
    Approved --> Applied: intent row, atomic write, approved hash recorded
    Approved --> Failed: write error (file untouched)
    Applied --> [*]
```
State names match the existing `PatchArtifactState` so the approval card can be reused.

```mermaid
flowchart LR
    U[User] -->|approve diff| CS[ContextService, main]
    M[Model output] -->|proposal only| CS
    R[(Flight Recorder)] -->|derive| H[Handoff]
    CS --> F[.orbyte/context files]
    CS --> DB[(approved hashes, snapshots)]
    F -->|approved hash only| INJ[buildInjection]
    DB -->|last approved text| INJ
    H --> INJ
    INJ --> A1[Claude Code run]
    INJ --> A2[Antigravity run]
    F -.OUC-2 managed block.-> AG[AGENTS.md]
    AG -.outside Orbyte.-> X[Any CLI]
```

## 8. Flight Recorder integration
New event types (recorder schema version bump): `context.supplied`, `context.proposed`, `context.approved`, `context.rejected`, `context.expired`, `context.external-change`, `context.restored`; OUC-2 adds `context.projected`, `context.projection-conflict`.
- Payloads hold hashes, file names, sizes and proposal ids, not full text. Text lives in `context_proposals`/`context_snapshots`, already redacted.
- Events without a task (panel edits) need a home; whether `AgentEvent.taskId` is mandatory is unknown (U6). If it is, those events are stored in the context tables only.
- Retention: snapshots 20 per file; decided proposals 90 days; both user-adjustable later. Recorder retention is unchanged (none today).
- Export: canonical files are already plain files. "Export history" writes snapshots and decisions to a user-chosen folder.
- Handoff derivation filters by workspace; the recorder's task list is global today.

## 9. Security
| Threat | Control |
|---|---|
| Prompt injection persisted into memory | Proposals only; diff approval; approved-hash check before injection |
| Unreviewed external edit injected | Last approved snapshot used; run flagged |
| Secret written to a tracked file | Redact before diff and before write; registered secrets included; proposals never read `.env*`, key or credential paths; approval dialog warns when redaction changed the text |
| Link or junction inside `.orbyte/context/` | Strict path policy on read and write; refuse |
| Fake or duplicated markers in `AGENTS.md` | Exact single-pair and hash rule; otherwise conflict |
| Cross-project leakage | Everything keyed by projectId and checked against the open workspace root |
| Context claiming authority | T1; no code path reads permissions from context |
| Oversized or binary content | Size caps (64 KB per file), UTF-8 text only, 1 MB IPC cap |
| Hooks as an execution vector | No hooks before OUC-4; then user-level only, explicit approval, fixed command, no shell interpolation |
Residual: pattern redaction misses unknown secret formats; outside-Orbyte CLIs read unreviewed files (T3); an approving user can still approve something wrong.

## 10. Recovery
- Write order: insert intent (file, new hash) → write temp → rename → record approved hash and snapshot → delete intent.
- Start-up: for each intent, if the file hash equals the intent hash, finish; otherwise delete the intent. The file then shows as approved or changed-outside, never half-written.
- Run crash: recorder `recover` marks the task interrupted; the handoff reports it as interrupted.
- Corrupt manifest or missing directory: OUC disabled for the project with a message; snapshots allow "Restore project memory".
- Rollback of the feature: disabling OUC stops injection and leaves all files intact.

## 11. Performance
- Before-run cost: three small file reads and hashes; target under 10 ms on the Phase 10 reference hardware, to be measured, not assumed.
- No extra model calls, except the automatic draft the user chose in Q4 (c): at most one per 30 minutes per folder, only after a completed run that changed files, skipped while a STATE.md proposal is pending. The draft is only ever a pending proposal.
- No watcher added in OUC-1; state is checked at run start and when the panel opens.
- Digest adds at most 8,000 chars per run; visible in "Context sent".

## 12. Compatibility limits
- Codex: documentation-only until installed and probed.
- Antigravity: prompt injection works through the existing adapter; native rule loading in `-p` unknown.
- Claude Code: adapter last verified against 2.1.325; the compatibility matrix file is stale and should be corrected under its own change.
- All stream formats may change between CLI versions; OUC-1 adds no new dependence on them.
