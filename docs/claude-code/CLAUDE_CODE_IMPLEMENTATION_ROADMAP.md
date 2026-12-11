# Implementation Roadmap (README phase 7; stop at each gate)

0. **Gate:** user authenticates; run live experiments in a temp workspace; record real stream samples as test fixtures; update POC results.
1. Schema: `claude-code` kind + target + registry quotaNotice + Zod fuzz tests.
2. Adapter: detect/version/capability matrix, spawn with env allowlist, NDJSON parser against captured fixtures, fake-CLI tests, SIGINT→tree-kill cancel.
3. Wire `modelClientFor`; generalise UI labels and provider filter; connect form (API key default, login acknowledgement).
4. Worktree isolation, dirty-state check, disclosure.
5. Permissions: version-gated; recorder events + dialog; SDK fallback if needed.
6. Session resume, structured tool-event progress.
7. Opt-in live tests; compatibility matrix doc; legal re-check before release (Commercial Terms if bundling; no "Claude Code" in the product name).
