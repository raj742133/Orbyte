# Claude Code CLI compatibility matrix (Phase 7)

Verified against `claude --version` = **2.1.251** on Windows 11, 2026-11-12, from `claude --help` only (no model call).

| Flag Orbyte passes | In `--help` | Use |
|---|---|---|
| `-p`, `--output-format stream-json`, `--verbose` | yes | non-interactive streaming run |
| `--permission-mode plan` | yes | read-only run; never `bypassPermissions` |
| `--allowedTools Read,Glob,Grep` | yes | the only tools the CLI may use |
| `--model`, `--effort` | yes | optional, from the chat's selector |
| `--resume <id>` | yes | continue a chat's CLI session |

Not used, by design: `--dangerously-skip-permissions`, `--allow-dangerously-skip-permissions`, `--input-format`, `--include-partial-messages`.

## Permissions gating
`--permission-prompt-tool` is **not** listed by 2.1.251, so no permission-request dialog is offered. This costs nothing today: runs are read-only (plan mode, three read tools), so the CLI never needs to ask. File changes come back as proposed patches and go through Orbyte's own diff approval. If a later version adds a prompt tool and Orbyte lets the CLI write, gate it on the version check here and add recorder events then.

## Worktree isolation
Not needed while runs are read-only (the CLI cannot write). It becomes required if the CLI is given write access, and for Phase 9 parallel workers.

## Re-check
Run `ORBYTE_LIVE=1 npx vitest run tests/integration/claude-flags.live.test.ts` after any Claude Code upgrade. The default config includes it but it is skipped without `ORBYTE_LIVE=1`.
