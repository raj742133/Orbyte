# Orbyte Universal Context (OUC) — 1. Inspection Report

**Status:** PLAN ONLY. Proposal under change control (`docs/IMPLEMENTATION_PLAN.md` §5). Not a competing roadmap: `Orbyte_BUILD_BLUEPRINT.md` stays canonical; nothing here is built.
**Inspected:** 2026-11-17, branch `review-risks` at `75b1cab`, working tree clean. Read-only.

## Evidence tags
- **V** Verified, read directly by the plan author in the repository or official documentation.
- **V-r** Verified by a read-only inspection pass and reported with file/line; not re-read by the plan author.
- **DNI** Documented, not implemented.
- **A** Assumption. **U** Unknown.

## 1. Inventory

| Area | What exists now | Evidence | Gap or concern |
|---|---|---|---|
| Project context | No project-level durable memory. The only memory is per-chat replay: a follow-up in the same chat is seeded from that chat's recorded events, capped at 12,000 chars. A new chat starts with nothing. **V** | `src/main/agent/tasks.ts:60,63,188`; `docs/claude-code/RATIONALE_CHAT_CONTINUATION.md` | The core gap OUC addresses. |
| Project context | Orbyte reads and writes no CLI instruction file. **V** | `grep "CLAUDE.md\|AGENTS.md\|GEMINI.md" src` returns nothing | Any projection to native files is entirely new. |
| Project context | The only context-injection seam is skills: text prepended to the seed. The only in-project directory Orbyte writes is `.orbyte/skills`. **V-r** | `tasks.ts:194-198`; `src/main/skills/installer.ts:168-177,443` | Precedent for `.orbyte/` storage and for seed injection. |
| CLI integrations | Two runnable adapters: Claude Code (`-p`, stream-json, prompt on stdin, 60k char cap) and Antigravity `agy` (`-p <prompt>` as an argument, 24k char cap). **V** flags, **V-r** caps | `src/main/providers/claude-code.ts:112-127`; `agent-cli.ts:153-163` | Antigravity's prompt budget is tight because it travels on the command line. |
| CLI integrations | No Codex provider kind, adapter, channel or test. Codex is not installed on this machine. **V-r** | `src/shared/schemas/providers.ts:6`; `docs/FEASIBILITY.md:21` | README and blueprint Phase 7 promise a Codex adapter (**DNI**). OUC cannot test Codex here. |
| CLI integrations | In propose mode the Claude adapter does not restrict setting sources, so the user's own `CLAUDE.md`, hooks and settings load. Act mode passes `--setting-sources project`. **V** | `claude-code.ts:123` | Native instruction files already influence Orbyte-launched Claude runs. A projection plus seed injection would duplicate text. |
| Session lifecycle | Native session ids (`--resume`, `--conversation`) are kept in an in-memory map on a client built per run, so they do not survive a run boundary or a restart. Continuity is Orbyte's replay. **V-r** | `providers/clients.ts:25-37`; `claude-code.ts:95` | Orbyte already owns continuity; OUC should extend that path, not native sessions. |
| Session lifecycle | Orbyte knows end-of-turn for runs it launches: a `result` line plus process exit. Direct file edits by a CLI are detected by a before/after tree snapshot. **V-r** | `claude-code.ts` parser; `src/main/agent/snapshot.ts`; `tasks.ts:227-248` | Nothing observes a CLI launched outside Orbyte. |
| Session lifecycle | Provider can be switched per run inside one chat. **V-r** | `src/renderer/src/AssistantPane.tsx:491,596` | Works within one chat only. |
| Flight Recorder | SQLite in userData, append-oriented, redacted payloads (64 KB cap), 18 event types, crash `recover` marks interrupted tasks. **V** types, **V-r** rest | `src/shared/schemas/agent.ts:7-26`; `src/main/agent/recorder.ts:20-39,241-255` | Event set is narrower than blueprint §10. No retention policy. `listTasks` is not filtered by workspace. |
| Persistence/versioning | `node:sqlite`, migrations v1 to v5. Atomic file write and hash-checked patch apply exist. Patch checkpoints are in memory and lost on restart. **V-r** | `workspace.ts:219-263`; `src/main/patch/engine.ts:70-130` | Reusable for context writes. Undo across restart does not exist. |
| Persistence/versioning | Project identity is `sha256(lowercased root path)` truncated to 16 hex. **V** | `tasks.ts:58` | Moving or renaming the folder orphans its history. No stable project id. |
| Persistence/versioning | No git worktree code. `TaskRun.worktreePath` is unused. **V-r** | `src/main/git.ts` | Blueprint §3 and §10 describe worktrees (**DNI**). |
| Permissions/security | Agent patches to any `.orbyte*` or `.git*` segment always need a click, even in autonomous mode. **V** | `src/main/agent/runtime.ts:24-36,109` | Agents cannot auto-write `.orbyte/context/` through Orbyte. A CLI running outside Orbyte can. |
| Permissions/security | Write policy refuses any path whose real path differs from its lexical path; read policy allows links that resolve inside the root. **V-r** | `src/main/fs-policy.ts:92-99` | Context reads must use the stricter write rule, or a link inside `.orbyte/context/` could pull `.env` into prompts. |
| Permissions/security | Redactor covers known token patterns and registered secrets; recorder redacts before persisting. No code redacts content written to project files. **V-r** | `src/main/redact.ts:4-15`; `recorder.ts:24-34` | Context files may be committed to git, so redaction before write is new work. Pattern redaction cannot catch unknown formats. |
| Permissions/security | IPC: allowlisted channels, origin check, 1 MB cap, Zod on request and response, safe-mode gate on write channels. **V-r** | `src/main/ipc/router.ts:48-78`; `src/shared/ipc/contract.ts` | New `context:*` channels follow the same pipeline. |
| UI/approval workflow | Per-patch approval card with a text unified diff; native dialogs for workspace trust, secrets and act-mode actions. Settings hold theme and accent only. **V-r** | `AssistantPane.tsx:158-180,1017`; `src/main/index.ts:95-203` | No screen exists for viewing or editing project memory. Diff card is reusable. |
| Testing/recovery | Vitest unit/integration/security suites; CLIs faked by Node scripts through `resolve`/`baseEnv`/`passEnv` injection; opt-in live tests behind `ORBYTE_LIVE=1`; Playwright E2E. **V-r** | `tests/integration/claude-code.test.ts:12-30`; `agent-cli.test.ts:48-58` | Same seams serve OUC. Known unstable tests: `pty.test.ts` kill test, one 8.3 path-policy test (last observed 2026-11-16). |
| Roadmap/dependencies | Blueprint phases 0 to 10; the latest commit is Phase 10. Universal context, project memory, handoff and AGENTS.md appear nowhere in README, blueprint or `docs/`. **V** | `Orbyte_BUILD_BLUEPRINT.md` §16; grep | OUC is a new capability and needs a `docs/CHANGELOG-DECISIONS.md` entry and a blueprint amendment before code. |
| Roadmap/dependencies | Mission Control has no code. Tasks run one at a time. **V-r** (single-run limit: **A**, reported, not re-read) | grep; blueprint §10 | Multi-agent context sharing has nothing to attach to yet. |

## 2. Mismatches between code and written plans

| # | Mismatch | Tag |
|---|---|---|
| M1 | Codex adapter promised (README:46,74; blueprint Phase 7); none exists. | V-r |
| M2 | Mission Control promised (blueprint Phase 9); no code. | V-r |
| M3 | Worktree isolation for CLI changes described (blueprint §3); the substitute in code is a snapshot diff recorded as `agent.direct-edit`. | V-r |
| M4 | `docs/claude-code/COMPATIBILITY_MATRIX.md` says verified against Claude Code 2.1.251 and that `--permission-prompt-tool` is unlisted; the adapter uses that flag and cites 2.1.325. | V |
| M5 | `claude-code.ts` header says runs are read-only; act mode edits and runs commands behind dialogs. | V |
| M6 | Gradio provider kinds are registered but cannot run tasks. | V-r |
| M7 | Blueprint §10 recorder scope (route decisions, commands, diagnostics, checkpoints) is wider than the 18 event types in code. | V |

These are recorded only. OUC does not fix them.

## 3. Official CLI documentation (checked 2026-11-17)

Exact page URLs must be re-opened and re-dated at gate OUC-0; only the sites and page names are recorded here.

| Topic | Claude Code (code.claude.com/docs: memory, hooks, cli-reference, headless) | Codex CLI (developers.openai.com/codex) | Antigravity (antigravity.google/docs) |
|---|---|---|---|
| Project instruction files | `./CLAUDE.md`, `./.claude/CLAUDE.md`, `./CLAUDE.local.md`, `.claude/rules/*.md` | `AGENTS.override.md`, else `AGENTS.md`, else configured fallback names; one file per directory | `AGENTS.md` or `GEMINI.md` per level, `.agents/AGENTS.md`, `.agents/GEMINI.md`, `.agents/rules/*.md` |
| Global | `~/.claude/CLAUDE.md`, managed policy file | `~/.codex/AGENTS.override.md` or `AGENTS.md` | `~/.gemini/AGENTS.md`, `~/.gemini/GEMINI.md` |
| Discovery | Upward walk at launch, subdirectories on demand, concatenated root to cwd | Git root down to cwd, concatenated | Workspace folder plus parents to repo root, cumulative |
| `AGENTS.md` | Read natively (v2.1.277+) only when no `CLAUDE.md`/`CLAUDE.local.md`; otherwise via `@AGENTS.md` | Native | Native |
| Imports | `@path`, 4 hops, relative to the importing file | None | `@[label](path)` |
| Size limits | Guidance under 200 lines; files over 4 MiB skipped | 32 KiB combined default (`project_doc_max_bytes`) | 24,000 bytes per rule file; 20,000-token budget for global plus always-on rules |
| Lifecycle hooks | `SessionStart`, `UserPromptSubmit`, `Stop` and others. `Stop` does not fire on user interrupt and is not guaranteed once per prompt. | `notify` (`agent-turn-complete` only) and hooks incl. `Stop`; project hooks need trust review | `.agents/hooks.json`: `SessionStart`, `PreInvocation`, `PostInvocation`, `Stop`; no trust gating documented |
| Dynamic injection | `--append-system-prompt`, hook `additionalContext` (10,000 chars) | `developer_instructions`, hook context on `SessionStart`/`UserPromptSubmit` | Hook `injectSteps` |
| Headless end-of-turn | Final stream-json `result` line | `turn.completed` / `turn.failed` in `codex exec --json` | `result` in `agy -p --output-format stream-json` |
| Transcripts | Internal format, changes between versions | Rollout path/format not documented | Not documented |

**Unknown (U), must be probed before any phase relies on it:**
- U1 Whether Antigravity loads rules and hooks in `-p` mode.
- U2 How Claude Code handles `@` imports and approval dialogs under `-p`.
- U3 Field schemas of the stream formats; none is guaranteed stable.
- U4 Cross-scope precedence in Claude Code when rules conflict.
- U5 Everything about Codex on this machine: not installed, no adapter.
- U6 Whether `AgentEvent.taskId` is mandatory (decides where context events not tied to a task are stored).

## 4. Risks and unsupported assumptions in the original concept

| # | Assumption in the concept | Finding |
|---|---|---|
| R1 | "Orbyte updates context after each prompt." | True only for runs Orbyte launches. Outside Orbyte, only optional hooks exist, they are not guaranteed, and installing them means writing executable config into the user's CLI settings. |
| R2 | "All CLIs receive the same context." | Orbyte can supply the same text. It cannot make a model read or obey it, and native loading in headless mode is unverified for Antigravity (U1). |
| R3 | Agents maintain the memory. | An agent that writes its own future instructions is a persistent prompt-injection path across tools. Repository content and model output are untrusted (blueprint §3). |
| R4 | Eight Markdown files plus a manifest. | `CURRENT_STATE`, `TASKS` and `HANDOFF` overlap; more files means more drift and more approvals. |
| R5 | Manifest tracks versions. | If the manifest stores content hashes and is committed, every branch switch or merge produces conflicts or false drift. |
| R6 | Native files are generated. | `CLAUDE.md` and `AGENTS.md` are user-owned in real projects (this repository has a hand-written `CLAUDE.md`). Whole-file generation would overwrite user work. |
| R7 | Transcripts can be mined for evidence. | Formats are internal or undocumented. Not usable. |
| R8 | Codex is a supported target. | No adapter, not installed. Documentation-only. |
