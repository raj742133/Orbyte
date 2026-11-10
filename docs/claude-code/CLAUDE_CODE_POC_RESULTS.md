# POC Results

Run 2026-11-10 against Claude Code **2.1.251**, signed in by the user (`authMethod: claude.ai`). I never read credential files or tokens. All runs used `--model haiku` in throwaway temp workspaces; the Orbyte repo was not touched. Scripts: `poc/claude-code-probe/probe.mjs` (detection) and two throwaway scripts in the session scratchpad (exp1, exp2), whose results are summarised here. Events were inspected by type/shape; message content was not mined.

| # | Test | Expected | Actual | Result |
|---|---|---|---|---|
| 1 | Detect install + version | path, version | `2.1.251 (Claude Code)` | PASS |
| 2 | Auth status | JSON | logged out earlier; after user login `loggedIn:true, authMethod:claude.ai, apiProvider:firstParty` | PASS |
| 3 | Flag probe | flag list | resume/continue/session-id/permission-mode/allow/disallow present; `--permission-prompt-tool`, `--permission-prompts` absent | PASS |
| 4 | Streaming (`-p --output-format stream-json --verbose --include-partial-messages`, prompt on stdin) | NDJSON | Exit 0. Event types seen: `system/hook_started`, `system/hook_response`, `system/init`, `system/status`, `stream_event/message_start`, `content_block_start`, `content_block_delta`, …, final `result`. Reply "pong" | PASS |
| 5 | `system/init` carries `session_id` and `permissionMode` | present | yes | PASS |
| 6 | `result` event fields | cost/turn data | `subtype`, `is_error`, `num_turns`, `result`, `permission_denials`, `duration_ms`, `ttft_ms`, `api_error_status`, `uuid`, `fast_mode_state`, `subagent_stats`, … | PASS |
| 7 | Resume via `--resume <session_id>` | same session, remembers context | same `session_id`; answered "pong" to the recall question | PASS |
| 8 | Tool events | `tool_use` in `assistant` messages, `tool_result` in `user` messages | confirmed; Read worked in plan mode | PASS |
| 9 | Headless permission denial (default mode, Write into workspace) | denial, no write | Tool result `is_error:true` ("requested permissions… haven't granted it yet"); `result.permission_denials[]` = `{tool_name, tool_use_id, tool_input}`; file unchanged; model asked for approval in text; exit 0 | PASS |
| 10 | Cancel via SIGINT mid-stream | clean stop | process ended with signal SIGINT; stream still produced a `result` event with partial text (counted to ~43 of 200). Run through `shell:true` on Windows, so whether SIGINT reached `claude` itself or the shell was not isolated | PARTIAL |

## Findings that change the design
1. **Permission requests are not a stream event on 2.1.251.** Denials appear only as an `is_error` tool result and in the final `result.permission_denials`. There is no way to approve mid-turn over this CLI version. A UI can offer "approve and re-run" (resume the session with an `--allowedTools` entry), or use the Agent SDK `canUseTool` for true interactive approval. This confirms the decision doc's SDK-fallback trigger.
2. **Writes outside the workspace.** A Write in default mode with a path-less request was auto-allowed into a CLI-managed per-session scratchpad dir under the user's temp folder (`…\Temp\claude\<workspace>\<session>\scratchpad`), not the workspace. Orbyte must treat that location as a side-effect surface and must not assume "no denial" means "nothing written".
3. **Hooks leak into headless runs.** `system/hook_started/hook_response` events fired because the user's own Claude settings hooks run in the child. Orbyte's parser must tolerate them, and users' hooks execute with Orbyte-spawned runs (consider `--setting-sources` / settings isolation after checking it exists in help).
4. **Child inherits the parent environment.** The spawned CLI behaved as an extension of the user's Claude configuration (hooks, scratchpad conventions). An env allowlist alone does not isolate it; document this.
5. Prompt via stdin works without `--input-format stream-json`; multi-turn streaming input was not tested.

## Not tested
Real interactive permission flow (`--permission-prompt-tool`, absent), `--input-format stream-json` multi-message input, `--continue`, `--session-id`, `--allowedTools` approve-and-rerun, Agent SDK, API-key auth mode, cancel with a direct (no-shell) spawn, Windows tree-kill behaviour, long runs, large outputs, other models. Single runs only; no repeatability measured.
