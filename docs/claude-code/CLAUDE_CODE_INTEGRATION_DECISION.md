# Decision

Scores 1–5 (higher is better) are my judgement, not measurements.

| Criterion | A. VS Code ext | B. CLI subprocess | C. Agent SDK | D. VS Code bridge |
|---|---|---|---|---|
| Feasibility | 1 | 4 | 4 | 2 |
| Policy clarity | 1 | 3 | 4 | 1 |
| Permission UX | 1 | 2 (on 2.1.251) | 5 | 1 |
| Fit with Orbyte architecture | 1 | 5 | 4 | 1 |
| Maintenance | 1 | 3 | 3 | 1 |
| **Total /25** | 5 | 17 | 20 | 6 |

**Primary: CLI subprocess (B).** Best fit with the existing `agent-cli` adapter and the README/BLUEPRINT rules, and it is the real Claude Code engine. (The SDK scores higher on this table; B is chosen for architectural fit and parity with the real tool. Revisit once live permission behaviour is captured.)
**Fallback: Agent SDK (C)** — better permission control and clearer API-key policy; adopt if CLI permission prompts stay unavailable.
**Rejected: A and D** — the extension cannot be hosted; bypassing its sign-in is out of bounds.
**Auth default: user's own API key.** Subscription sign-in via the unmodified CLI is ambiguous and needs explicit acknowledgement. Orbyte must never offer its own claude.ai login or touch credentials.
**Gate to proceed:** the user authenticates once so stream-json schema, resume, cancel and permission behaviour can be captured.
