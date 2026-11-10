# ClaudeCodeProvider — Architecture (design only; nothing implemented)

## Shape
New `ProviderKind` `claude-code` with a strict target schema: `command: z.literal('claude')` (no user paths, same rule as `agy`), `auth: 'cli-login' | 'api-key'`, `model`, `permissionMode` (default `plan` or `default`; `bypassPermissions` never offered), `timeoutMs`. Adds a `superRefine` branch; `modelClientFor` returns `createClaudeCodeClient`.

## Process model (CLI path, primary)
- Resolve `claude` with existing `which()`; run `--version` and `auth status --json`; probe flags from `--help`; cache a compatibility record per version.
- Spawn via `spawnStream`: `claude -p --input-format stream-json --output-format stream-json --verbose --include-partial-messages [--resume id] --permission-mode <m> --allowedTools/--disallowedTools`. `shell:false`, cwd = worktree, env **allowlist** (PATH, HOME/USERPROFILE, APPDATA, TEMP, proxy vars, `CLAUDE_CONFIG_DIR`; `ANTHROPIC_API_KEY` only in api-key mode). Do not strip auth state; never read it.
- Cancel: SIGINT first, tree-kill after a grace period. SIGTERM is not the normal path.
- Sessions: persist `session_id` per Orbyte task; `--resume` for follow-ups.
- Parse NDJSON defensively (unknown event types logged, not fatal). **The event schema must be captured live before the parser is written.**

## Auth
- `api-key`: key in Orbyte's secret store → child env only → registered with the redactor. Recommended default.
- `cli-login`: Orbyte shows status from `auth status`, opens the user's terminal running `claude auth login`. Orbyte never touches credentials. Legal status ambiguous → UI disclosure and explicit acknowledgement.

## Permissions
Version-gated. If the CLI lacks `--permission-prompt-tool`, offer only `plan`/`default` + allow/deny lists and surface denials as events. On ≥2.1.259 or via the Agent SDK, map permission requests to new recorder events and an Orbyte dialog. Diff approval ≠ command approval (README:56). Run in a dedicated git worktree (BLUEPRINT:34) with disclosure that it is not a sandbox.

## Recorder / UI
Reuse `provider.run`; add event types for tool use and permission. Progress stays plain text first. UI: generalise ConnectCli by kind, `loadProviders` filter, labels not hard-coded "Antigravity".

## Security
Zod on every IPC; renderer never sees keys or commands; stdout cap, timeouts, redaction (`sk-ant-` pattern exists); fake-CLI tests in CI, live tests opt-in; product naming avoids "Claude Code".

## Fallback
Agent SDK sidecar (child of main) when richer permission UX is needed; API-key auth only.
