# Rationale: letting the Claude CLI edit files and run commands

Status: built (opt-in `agentMode: 'act'` on a claude-code provider, added via the Connect form checkbox). Unit and adapter-args tests pass against a fake CLI; the full adapter-to-real-CLI act flow has not been run. Requested by the user ("Edit files + run commands").

Deviation from the proposal: no separate git snapshot; `tasks.ts` already reports changed files. Dialog: Allow once / Deny, default Deny, safe mode denies, the approval tool is not in --allowedTools.

## Today
`claude-code.ts` runs `claude -p` with `--permission-mode plan` and `--allowedTools Read,Glob,Grep` (+ preview MCP tools). File changes return as patch proposals through the ApprovalBroker. Run command / Use browser / Run tests show "Not available yet" in the Tools panel.

## Proposed
An opt-in per-provider setting `agentMode: 'propose' | 'act'` (default `propose`, so existing behavior is unchanged).
In `act` mode:
- `--permission-mode default` (not `bypassPermissions`, not `acceptEdits`), so every Edit/Write/Bash is a permission request.
- Orbyte answers each request itself, in the main process, through a permission-prompt MCP tool on the existing loopback preview MCP server. A native `dialog.showMessageBox` shows the tool and its exact input (the full command line or the file path and diff size). The renderer cannot click it. Choices: Allow once / Deny. No "always allow" in the first version.
- Before the first write of a run, take a git snapshot (existing `snapshot.ts`) so the whole run can be undone.
- Commands run with the CLI's own cwd (the project). A worktree is isolation, not a sandbox: an approved command can still reach the network and the rest of the disk. The dialog says so.
- Safe mode refuses all of it. Output stays untrusted.
- The Tools panel rows turn into "Asks first" for Run command / Run tests when `act` is on.

## Verified on 2026-11-16 (real runs, Claude Code 2.1.325, haiku, throw-away folder, no project files touched)
- `claude -p --output-format stream-json --verbose --permission-mode default --mcp-config <http mcp> --permission-prompt-tool mcp__<server>__<tool>` works. For each action needing permission the CLI calls that MCP tool with `{tool_name, input, tool_use_id}` (seen: `Write` with file_path/content, and a shell tool with command/description).
- Replying `{"behavior":"allow","updatedInput":<input>}` as the tool's text content made the action run (a.txt and a folder were created). Replying `{"behavior":"deny","message":"..."}` blocked it and the model reported the denial (b.txt not created).
- On Windows the shell tool is named `PowerShell`, not `Bash`; the allow/deny logic must not depend on the name.
- Read-only commands such as `echo` were NOT sent to the tool (auto-allowed by the CLI), even with user settings in play, so the dialog covers writes and non-trivial commands only. User allow rules in `~/.claude` can also skip the prompt; pass `--setting-sources project` to keep the user's allow-list out (it was used in the passing runs).
- The Claude version here (2.1.325) differs from the one the adapter was written against (2.1.251).

## Still NOT verified
- Behavior while a dialog is open and the run is cancelled or times out.
- Whether `--setting-sources project` also drops user hooks Orbyte currently discloses.
- The native dialog itself (shown by the main process) has no automated test.

## Verified in the adapter (2026-11-16)
`tests/integration/zz-act-real.live.test.ts` (ORBYTE_LIVE=1, one haiku call, throw-away folder): the real adapter plus the real MCP approve tool with a stub approver. An allowed Write created the file, a denied one did not. The native dialog was not exercised.

## Risks
Approval fatigue; a single approved command can do anything the user can do; CLI hooks/settings of the user still apply. This weakens CLAUDE.md rule 9 ("diff approval does not authorize commands") only in the sense that commands get their own separate approval, which keeps the rule intact.
