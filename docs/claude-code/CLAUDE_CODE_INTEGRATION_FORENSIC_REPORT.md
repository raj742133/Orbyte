# Claude Code Integration — Forensic Report

Date: 2026-11-10. Status: research phase. No existing Orbyte file was modified for this report.
Legend: **[V]** verified (source code, installed CLI output, or official page text read this session) · **[A]** assumption · **[H]** hypothesis.

## 1. Orbyte baseline [V — read from source]
- Antigravity adapter: `src/main/providers/agent-cli.ts` (not `src/main/agent/`). Spawns `agy -p <text> --output-format stream-json` with `shell:false`, absolute exe, stdin ignored, 10 MB stdout cap, timeout, tree-kill on cancel. Login mode relies on the CLI's own cached sign-in; Orbyte never reads it.
- Runtime (`agent/runtime.ts`) expects a JSON turn protocol (`final` | `patch`); patches go through PatchEngine + ApprovalBroker. There is **no tool-call / command approval flow** today.
- Plug-in points: `ProviderKind` enum + target schema (`shared/schemas/providers.ts`; a new kind needs its own `superRefine` branch), `modelClientFor` (`providers/clients.ts`, currently throws for non-agent-cli), `registry.ts` quotaNotice/normalisation, `AssistantPane` filter `kind==='agent-cli'`, `tasks.ts` hard-coded "Antigravity CLI" summary. DB `providers.kind` has no CHECK, so no migration.
- Project rules: README:46 and BLUEPRINT:106-108 — integrate Claude Code only via documented interfaces, no cookie scraping or private-endpoint reverse engineering, versioned compatibility matrix, worktree + disclosure because Claude Code owns its own tool loop.

## 2. Approaches
### A. Official VS Code extension outside VS Code — NOT VIABLE [V/A]
The extension needs the VS Code extension-host API (webview, commands, workspace). Orbyte (Electron + Monaco) does not provide it. Reimplementing it, or patching/rehosting the extension to bypass its sign-in, would modify Anthropic's product and is excluded by the brief. Its login is browser OAuth into the bundled `claude` binary [per docs]; there is no documented API to borrow that session.

### B. Claude Code CLI as a subprocess — VIABLE [flags verified; runtime unverified]
Installed: Claude Code **2.1.251**. `claude auth login|logout|status` exist; `status` exits 0 logged-in / 1 not; observed JSON fields: `loggedIn, authMethod, apiProvider, analyticsDisabled, projectsDirectory`. Headless flags present in help: `-p`, `--input-format stream-json`, `--output-format stream-json`, `--verbose`, `--include-partial-messages`, `--resume`, `--continue`, `--session-id`, `--permission-mode`, `--allowedTools`, `--disallowedTools`.
**Absent from 2.1.251 help:** `--permission-prompt-tool` and `--permission-prompts host|none` (docs list them from 2.1.259+). A host-side interactive permission prompt over the CLI therefore cannot be built on this version without an upgrade. `configDirectory` in `auth status` needs 2.1.268+.

### C. Agent SDK — VIABLE, different contract [per docs]
Offers a `canUseTool` callback and `interrupt()`; first-class permission UI. Docs recommend API-key auth for products. Not interchangeable with the CLI: different process model, options and auth.

### D. Hidden VS Code instance as execution host — NOT RECOMMENDED [A]
Heavy and fragile; no documented bridge; still needs the extension's own session. Adds an app dependency without a capability B/C lack.

## 3. Legal / policy (paraphrased from official pages by a fetch agent)
Sources: https://code.claude.com/docs/en/legal-and-compliance.md · https://www.anthropic.com/legal/consumer-terms · https://www.anthropic.com/legal/commercial-terms · https://code.claude.com/docs/en/agent-sdk/overview.md

**Verbatim quotes are not reproduced here; re-read the pages before relying on any line.** Classification is my reading, not an Anthropic guarantee, and not legal advice.

| # | Question | Classification |
|---|---|---|
| 1 | Third-party product offering claude.ai (Pro/Max) login | Prohibited per docs |
| 2 | Routing a third party's requests through a user's Pro/Max credentials | Prohibited per docs |
| 3 | Reading/copying credential files or tokens | Prohibited by the brief; no permission in docs |
| 4 | End user signs in to the unmodified `claude` binary; Orbyte only spawns it | Ambiguous |
| 5 | API-key auth (user's own Console key) in a third-party product | Permitted (documented path) |
| 6 | Bundling/redistributing the binary | Needs Commercial Terms; ambiguous otherwise |
| 7 | "Claude Code" in a product name | Prohibited by branding guidance |
| 8 | Modifying the binary | Prohibited |
| 9 | Spawning the CLI with documented flags | Permitted as an interface; overall product compliance ambiguous |
| 10 | Bedrock/Vertex providers | Permitted via documented env config |

## 4. Live protocol experiments — RUN (after the user signed in)
The CLI was signed out; the user ran `claude auth login` themselves. No credential or token access by me. Results are in `CLAUDE_CODE_POC_RESULTS.md`. Verified: stream-json event types, `session_id` in `system/init`, `--resume` keeps context, tool_use/tool_result shapes, headless permission denial reported in `result.permission_denials`, SIGINT yields a `result` event (shell-wrapped; direct spawn untested). Key finding: on 2.1.251 permission requests are **not** a mid-turn event, so interactive approval needs the Agent SDK or approve-and-resume. SIGTERM behaviour (exit 143) remains docs-only.
